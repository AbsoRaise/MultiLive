package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
	"multilive/host/internal/control"
)

var createProcessWithToken = windows.NewLazySystemDLL("advapi32.dll").NewProc("CreateProcessWithTokenW")

var errMissingLinkedToken = errors.New("Windows 未提供当前用户的 UAC 普通关联令牌，请使用普通终端")

func launchManagedIfElevated(ctx context.Context, encoder string, input io.Reader, allowFallback bool) (handled, administrator bool, err error) {
	elevated, err := tokenDWORD(windows.GetCurrentProcessToken(), windows.TokenElevation)
	if err != nil {
		return true, false, fmt.Errorf("无法判断托管启动器的 Windows 权限：%w", err)
	}
	if elevated == 0 {
		return false, false, nil
	}
	if err := control.CheckInteractiveDesktop(); err != nil {
		return true, false, fmt.Errorf("Windows Host 托管启动的桌面检查失败：%w", err)
	}
	err = runUnelevatedHost(ctx, encoder, input)
	if allowFallback && errors.Is(err, errMissingLinkedToken) && ctx.Err() == nil {
		return false, true, nil
	}
	if err != nil && !errors.Is(err, context.Canceled) {
		err = fmt.Errorf("无法以普通权限运行 Windows Host：%w", err)
	}
	return true, false, err
}

func linkedTokenError(err error) error {
	if errors.Is(err, windows.ERROR_NO_SUCH_LOGON_SESSION) {
		return fmt.Errorf("%w：%w", errMissingLinkedToken, err)
	}
	return fmt.Errorf("无法读取当前用户的 UAC 普通关联令牌：%w", err)
}

func ordinaryDesktopToken() (windows.Token, error) {
	var current windows.Token
	if err := windows.OpenProcessToken(windows.CurrentProcess(), windows.TOKEN_QUERY, &current); err != nil {
		return 0, fmt.Errorf("无法读取启动器的用户令牌：%w", err)
	}
	defer current.Close()
	linked, err := current.GetLinkedToken()
	if err != nil {
		return 0, linkedTokenError(err)
	}
	defer linked.Close()
	if err := control.CheckStandardToken(linked); err != nil {
		return 0, fmt.Errorf("UAC 关联令牌不具备所需的普通权限：%w", err)
	}

	// The linked token can be query-only. The desktop shell can supply a
	// primary token, provided it belongs to the same ordinary logon.
	var shellPID uint32
	if _, err := windows.GetWindowThreadProcessId(windows.GetShellWindow(), &shellPID); err != nil {
		return 0, fmt.Errorf("找不到当前交互桌面的 Windows Shell：%w", err)
	}
	process, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, shellPID)
	if err != nil {
		return 0, fmt.Errorf("无法检查 Windows Shell 的权限：%w", err)
	}
	defer windows.CloseHandle(process)
	var desktop windows.Token
	if err := windows.OpenProcessToken(process, windows.TOKEN_QUERY|windows.TOKEN_DUPLICATE, &desktop); err != nil {
		return 0, fmt.Errorf("无法读取 Windows Shell 的令牌：%w", err)
	}
	defer desktop.Close()

	const workerRights = windows.TOKEN_QUERY | windows.TOKEN_DUPLICATE | windows.TOKEN_ASSIGN_PRIMARY
	var worker windows.Token
	if err := windows.DuplicateTokenEx(desktop, workerRights, nil, windows.SecurityImpersonation, windows.TokenPrimary, &worker); err != nil {
		return 0, fmt.Errorf("无法取得该用户的普通主令牌：%w", err)
	}
	if err := validateDesktopToken(current, linked, worker); err != nil {
		worker.Close()
		return 0, err
	}
	return worker, nil
}

func validateDesktopToken(current, linked, worker windows.Token) error {
	if err := control.CheckStandardToken(worker); err != nil {
		return fmt.Errorf("Windows Shell 不具备所需的普通权限：%w", err)
	}
	currentUser, err := current.GetTokenUser()
	if err != nil {
		return fmt.Errorf("无法确认启动器的 Windows 用户：%w", err)
	}
	var currentSession uint32
	if err := windows.ProcessIdToSessionId(windows.GetCurrentProcessId(), &currentSession); err != nil {
		return fmt.Errorf("无法确认启动器的 Windows 会话：%w", err)
	}
	for _, token := range []windows.Token{linked, worker} {
		user, err := token.GetTokenUser()
		if err != nil {
			return fmt.Errorf("无法确认普通令牌的 Windows 用户：%w", err)
		}
		session, err := tokenDWORD(token, windows.TokenSessionId)
		if err != nil {
			return fmt.Errorf("无法确认普通令牌的 Windows 会话：%w", err)
		}
		if err := checkManagedTokenIdentity(currentUser.User.Sid, user.User.Sid, currentSession, session); err != nil {
			return err
		}
	}
	linkedLogon, err := tokenLogon(linked)
	if err != nil {
		return fmt.Errorf("无法确认 UAC 关联令牌的登录标识：%w", err)
	}
	workerLogon, err := tokenLogon(worker)
	if err != nil {
		return fmt.Errorf("无法确认 Windows Shell 的登录标识：%w", err)
	}
	if linkedLogon != workerLogon {
		return errors.New("Windows Shell 与启动器的普通 UAC 令牌不属于同一次登录，请使用普通终端")
	}
	return nil
}

func checkManagedTokenIdentity(currentUser, workerUser *windows.SID, currentSession, workerSession uint32) error {
	if !currentUser.Equals(workerUser) {
		return errors.New("普通令牌与启动器的 Windows 用户不一致，请使用当前桌面用户的普通终端")
	}
	if currentSession == 0 || currentSession != workerSession {
		return errors.New("普通令牌与启动器的 Windows 会话不一致，请从已登录桌面启动")
	}
	return nil
}

func tokenDWORD(token windows.Token, kind uint32) (value uint32, err error) {
	var size uint32
	err = windows.GetTokenInformation(token, kind, (*byte)(unsafe.Pointer(&value)), 4, &size)
	if err == nil && size != 4 {
		err = errors.New("Windows 令牌数据长度异常")
	}
	return value, err
}

func tokenLogon(token windows.Token) (windows.LUID, error) {
	// TOKEN_STATISTICS, from winnt.h.
	var stats struct {
		TokenID, AuthenticationID  windows.LUID
		ExpirationTime             int64
		TokenType, Impersonation   uint32
		DynamicCharged, Available  uint32
		GroupCount, PrivilegeCount uint32
		ModifiedID                 windows.LUID
	}
	var size uint32
	if err := windows.GetTokenInformation(token, windows.TokenStatistics, (*byte)(unsafe.Pointer(&stats)), uint32(unsafe.Sizeof(stats)), &size); err != nil {
		return windows.LUID{}, err
	}
	if size != uint32(unsafe.Sizeof(stats)) {
		return windows.LUID{}, errors.New("Windows 登录标识数据长度异常")
	}
	return stats.AuthenticationID, nil
}

func configureManagedPanel(cmd *exec.Cmd) {
	// A browser opened for the operator must outlive the Host's capture job.
	cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: windows.CREATE_BREAKAWAY_FROM_JOB}
}

func runUnelevatedHost(ctx context.Context, encoder string, input io.Reader) error {
	token, err := ordinaryDesktopToken()
	if err != nil {
		return err
	}
	defer token.Close()

	inR, inW, err := os.Pipe()
	if err != nil {
		return fmt.Errorf("无法创建 Host 输入管道：%w", err)
	}
	defer inR.Close()
	defer inW.Close()
	outR, outW, err := os.Pipe()
	if err != nil {
		return fmt.Errorf("无法创建 Host 输出管道：%w", err)
	}
	defer outR.Close()
	defer outW.Close()
	errR, errW, err := os.Pipe()
	if err != nil {
		return fmt.Errorf("无法创建 Host 诊断管道：%w", err)
	}
	defer errR.Close()
	defer errW.Close()

	job, err := createManagedJob()
	if err != nil {
		return fmt.Errorf("无法建立 Host 退出清理：%w", err)
	}
	defer windows.CloseHandle(job)

	exe, err := os.Executable()
	if err != nil {
		return fmt.Errorf("无法定位当前 Windows Host：%w", err)
	}
	args := []string{exe, managedWorkerArg}
	if encoder != "" {
		args = append(args, "--ffmpeg", encoder)
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	process, err := startOrdinaryWorker(token, args, [3]*os.File{inR, outW, errW})
	if err != nil {
		return err
	}
	inR.Close()
	outW.Close()
	errW.Close()
	if err := bindManagedWorker(job, process); err != nil {
		return err
	}

	return relayManagedWorker(ctx, job, process, input, inW, os.Stdout, outR, os.Stderr, errR)
}

func bindManagedWorker(job, process windows.Handle) error {
	if err := windows.AssignProcessToJobObject(job, process); err != nil {
		// Until stdin is forwarded the worker cannot start a room.
		_ = windows.TerminateProcess(process, 1)
		windows.CloseHandle(process)
		return fmt.Errorf("无法将普通权限 Host 纳入退出清理：%w", err)
	}
	return nil
}

func createManagedJob() (windows.Handle, error) {
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return 0, err
	}
	var limits windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION
	limits.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | windows.JOB_OBJECT_LIMIT_BREAKAWAY_OK
	if _, err := windows.SetInformationJobObject(job, windows.JobObjectExtendedLimitInformation, uintptr(unsafe.Pointer(&limits)), uint32(unsafe.Sizeof(limits))); err != nil {
		windows.CloseHandle(job)
		return 0, err
	}
	return job, nil
}

func startOrdinaryWorker(token windows.Token, args []string, files [3]*os.File) (windows.Handle, error) {
	if err := createProcessWithToken.Find(); err != nil {
		return 0, fmt.Errorf("Windows 普通权限启动接口不可用：%w", err)
	}
	application, err := windows.UTF16PtrFromString(args[0])
	if err != nil {
		return 0, err
	}
	command, err := windows.UTF16PtrFromString(windows.ComposeCommandLine(args))
	if err != nil {
		return 0, err
	}
	desktop, err := windows.UTF16PtrFromString(`WinSta0\Default`)
	if err != nil {
		return 0, err
	}
	env, err := windows.GetEnvironmentStrings()
	if err != nil {
		return 0, fmt.Errorf("无法读取托管启动环境：%w", err)
	}
	defer windows.FreeEnvironmentStrings(env)

	var std [3]windows.Handle
	for i, file := range files {
		current := windows.CurrentProcess()
		if err := windows.DuplicateHandle(current, windows.Handle(file.Fd()), current, &std[i], 0, true, windows.DUPLICATE_SAME_ACCESS); err != nil {
			return 0, fmt.Errorf("无法传递普通权限 Host 的标准句柄：%w", err)
		}
		defer windows.CloseHandle(std[i])
	}
	startup := windows.StartupInfo{
		// CreateProcessWithTokenW transfers these three standard handles.
		Cb: uint32(unsafe.Sizeof(windows.StartupInfo{})), Desktop: desktop,
		Flags:      windows.STARTF_USESTDHANDLES | windows.STARTF_USESHOWWINDOW,
		ShowWindow: windows.SW_HIDE,
		StdInput:   std[0], StdOutput: std[1], StdErr: std[2],
	}
	var child windows.ProcessInformation
	ok, _, callErr := createProcessWithToken.Call(uintptr(token), 0, uintptr(unsafe.Pointer(application)),
		uintptr(unsafe.Pointer(command)), windows.CREATE_UNICODE_ENVIRONMENT|windows.CREATE_NO_WINDOW,
		uintptr(unsafe.Pointer(env)), 0, uintptr(unsafe.Pointer(&startup)), uintptr(unsafe.Pointer(&child)))
	if ok == 0 {
		return 0, fmt.Errorf("Windows 无法创建普通权限 Host，请检查桌面会话或使用普通终端：%w", callErr)
	}
	windows.CloseHandle(child.Thread)
	return child.Process, nil
}

func relayManagedWorker(ctx context.Context, job, process windows.Handle, input io.Reader, inW *os.File, output io.Writer, outR *os.File, diagnostics io.Writer, errR *os.File) error {
	stdinDone := make(chan struct{})
	go func() {
		_, _ = io.Copy(inW, input)
		_ = inW.Close()
		close(stdinDone)
	}()
	stdoutDone, stderrDone := make(chan struct{}), make(chan struct{})
	go func() {
		_, _ = io.Copy(output, outR)
		close(stdoutDone)
	}()
	go func() {
		_, _ = io.Copy(diagnostics, errR)
		close(stderrDone)
	}()

	done := make(chan error, 1)
	go func() {
		defer windows.CloseHandle(process)
		done <- waitManagedWorker(process)
	}()
	var result error
	select {
	case result = <-done:
	case <-stdinDone:
		result = waitManagedShutdown(done)
	case <-ctx.Done():
		go inW.Close()
		_ = waitManagedShutdown(done)
		result = ctx.Err()
	}
	// Kill a blocked confirmation or an encoder that outlived the worker.
	// If this fails, the caller still closes the job's last handle on return.
	if err := windows.TerminateJobObject(job, 1); err != nil {
		return fmt.Errorf("无法终止 Host 作业：%w", err)
	}
	<-stdoutDone
	<-stderrDone
	return result
}

func waitManagedShutdown(done <-chan error) error {
	grace := time.NewTimer(2 * time.Second)
	defer grace.Stop()
	select {
	case err := <-done:
		return err
	case <-grace.C:
		return context.Canceled
	}
}

func waitManagedWorker(process windows.Handle) error {
	if _, err := windows.WaitForSingleObject(process, windows.INFINITE); err != nil {
		return fmt.Errorf("无法等待 Host 工作进程退出：%w", err)
	}
	var code uint32
	if err := windows.GetExitCodeProcess(process, &code); err != nil {
		return fmt.Errorf("无法读取 Host 工作进程的退出状态：%w", err)
	}
	if code != 0 {
		return fmt.Errorf("普通权限 Host 已退出（状态码 %d）", code)
	}
	return nil
}
