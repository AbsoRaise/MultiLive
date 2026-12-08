package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/google/uuid"
	"multilive/host/internal/capture"
	"multilive/host/internal/control"
	"multilive/host/internal/panel"
	"multilive/host/internal/session"
)

const windowTitle = "MultiLive 本机远程协助"
const managedWorkerArg = "--managed-worker"

func main() {
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt)
	defer cancel()
	if err := run(ctx, os.Args[1:], os.Stdin, os.Stdout, os.Stderr); err != nil && !errors.Is(err, context.Canceled) {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func run(ctx context.Context, args []string, input io.Reader, output, diagnostics io.Writer) error {
	worker := len(args) > 0 && args[0] == managedWorkerArg
	if worker {
		args = args[1:]
	}
	flags := flag.NewFlagSet("multilive-host", flag.ContinueOnError)
	flags.SetOutput(diagnostics)
	managedFlag := flags.Bool("managed", false, "由 MultiLive 启动器提供本地会话")
	encoder := flags.String("ffmpeg", "", "可信 FFmpeg 可执行文件的绝对路径")
	if err := flags.Parse(args); errors.Is(err, flag.ErrHelp) { return nil } else if err != nil { return err }
	if flags.NArg() != 0 { return errors.New("独立加入时请在终端提示后粘贴邀请链接，不要把邀请作为命令参数") }
	managed := *managedFlag || worker
	if !managed {
		if err := checkHostDesktop(runtime.GOOS, runtime.GOARCH, control.CheckDesktop); err != nil {
			return err
		}
	}

	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	reader := bufio.NewReaderSize(input, 4096)
	var credentials session.Credentials
	var invite session.Invite
	var publicOrigin string
	var attached, allowAdminFallback, administrator bool
	if managed {
		// The elevated launcher releases this input only after binding the worker to its job.
		var launch struct {
			session.Credentials
			PublicOrigin       string `json:"publicOrigin"`
			Attached           bool   `json:"attached"`
			AllowAdminFallback bool   `json:"allowAdminFallback"`
		}
		line, err := readLine(reader)
		if err != nil || json.Unmarshal([]byte(line), &launch) != nil || launch.Credentials.Validate() != nil {
			return errors.New("启动器未提供有效的本机房间会话")
		}
		credentials = launch.Credentials
		attached = launch.Attached
		publicOrigin, err = managedPublicOrigin(launch.PublicOrigin)
		if err != nil {
			return err
		}
		allowAdminFallback = launch.AllowAdminFallback && attached && strings.HasPrefix(credentials.Origin, "http://127.0.0.1:")
		if !worker && runtime.GOOS == "windows" && runtime.GOARCH == "amd64" {
			// Replay only the validated first line, then forward EOF from the parent pipe.
			var handled bool
			handled, administrator, err = launchManagedIfElevated(ctx, *encoder, io.MultiReader(strings.NewReader(line+"\n"), reader), allowAdminFallback)
			if handled {
				if attached && errors.Is(err, errMissingLinkedToken) {
					fmt.Fprintln(output, "missing-linked-token")
				}
				return err
			}
		}
		go func() {
			// The parent holds stdin open while this room is running.
			_, _ = reader.ReadByte()
			cancel()
		}()
	}

	checkDesktop := control.CheckDesktop
	if administrator {
		checkDesktop = control.CheckAdministratorDesktop
	}
	if managed {
		if err := checkHostDesktop(runtime.GOOS, runtime.GOARCH, checkDesktop); err != nil {
			return err
		}
	}
	if err := ctx.Err(); err != nil {
		return err
	}

	path := *encoder
	if path == "" { path = os.Getenv("MULTILIVE_FFMPEG") }
	path, err := encoderPath(path)
	if err != nil { return err }
	display, err := capture.Primary()
	if err != nil { return errors.New("无法读取本机主显示器") }
	sink, err := control.NewWindowsSink(display.X, display.Y, display.Width, display.Height, administrator)
	if err != nil { return errors.New("本机桌面无法初始化输入执行端") }

	if !managed {
		fmt.Fprintln(diagnostics, "请粘贴受信任的 MultiLive 房间邀请链接并按 Enter。")
		line, err := readLine(reader)
		if err != nil { return errors.New("未读取到有效邀请") }
		invite, err = session.ParseInvite(line)
		if err != nil { return err }
		credentials.Origin = invite.Origin
	}

	options := session.Options{
		Attached: attached,
		Manager:  control.New(sink),
		Capture: func(ctx context.Context, send func([]byte, time.Duration) error) error {
			return capture.Stream(ctx, path, display, send)
		},
		DesktopOK:     func() bool { return checkDesktop() == nil },
		EmergencyStop: func() bool { return control.EmergencyPressed(administrator) },
	}
	var operator *panel.Panel
	if !attached {
		roomSite := credentials.Origin
		if publicOrigin != "" {
			roomSite = publicOrigin + "（临时公网入口）"
		}
		prompt := fmt.Sprintf("房间站点：%s\n共享来源：本机主显示器（%d×%d）\n\n允许成员请求控制，但每次仍须在这台电脑确认。主屏画面会发送给房间成员，远端键鼠可能切换应用。\n\n开始共享并接受控制申请？", roomSite, display.Width, display.Height)
		if err := ctx.Err(); err != nil {
			return err
		}
		if !control.Confirm(windowTitle, prompt) {
			return errors.New("本机未同意共享和控制申请")
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		if current, err := capture.Primary(); err != nil || current != display {
			return errors.New("主显示器已变更；请重新启动并确认")
		}
		operator, err = panel.Start(cancel)
		if err != nil {
			return errors.New("无法启动本机管理页")
		}
		defer operator.Close()
		if err := openPanel(operator.URL(), worker); err != nil {
			return errors.New("无法打开本机管理页，请检查默认浏览器")
		}
		wait, stopWaiting := context.WithTimeout(ctx, 20*time.Second)
		err = operator.Wait(wait)
		stopWaiting()
		if err != nil {
			return errors.New("本机管理页未连接，未开启共享")
		}
		options.Approve = func(label string) bool {
			return control.Confirm(windowTitle, fmt.Sprintf("房间站点：%s\n请求者昵称：%s（未经身份验证）\n请求来源：本机主显示器\n\n只同意你认识的观众。允许本次键鼠控制？", roomSite, label))
		}
		options.Indicator = operator.Indicator
	}
	if !managed {
		credentials, err = session.Join(ctx, invite, "Windows 共享端")
		if err != nil {
			return err
		}
	}
	sourceID, err := uuid.NewRandom()
	if err != nil {
		return errors.New("无法创建共享会话标识")
	}
	options.Credentials, options.SourceID = credentials, sourceID.String()
	options.Ready = func() {
		if operator != nil {
			operator.Ready()
		}
		if worker {
			fmt.Fprintln(diagnostics, "Windows Host 正以普通权限运行。")
		}
		if administrator {
			fmt.Fprintln(diagnostics, "本次主屏共享正在使用管理员权限。仅批准你信任的请求者。")
			fmt.Fprintln(output, "ready-administrator")
		} else if managed {
			fmt.Fprintln(output, "ready")
		} else {
			fmt.Fprintln(output, "已加入房间并共享主显示器，Ctrl+C 结束共享。")
		}
	}
	return session.Run(ctx, options)
}

func checkHostDesktop(goos, goarch string, check func() error) error {
	if goos != "windows" || goarch != "amd64" {
		return errors.New("Windows Host 仅支持 Windows x64")
	}
	if err := check(); err != nil {
		return fmt.Errorf("Windows Host 桌面检查失败：%w", err)
	}
	return nil
}

func managedPublicOrigin(raw string) (string, error) {
	if raw == "" { return "", nil }
	origin, err := session.ParseOrigin(raw)
	if err != nil || origin != raw || !strings.HasPrefix(origin, "https://") {
		return "", errors.New("启动器未提供有效的公网 HTTPS 站点")
	}
	return origin, nil
}

func openPanel(url string, worker bool) error {
	root := os.Getenv("SystemRoot")
	if !filepath.IsAbs(root) { return errors.New("Windows system directory unavailable") }
	cmd := exec.Command(filepath.Join(root, "System32", "rundll32.exe"), "url.dll,FileProtocolHandler", url)
	if worker { configureManagedPanel(cmd) }
	if err := cmd.Start(); err != nil { return err }
	go func() { _ = cmd.Wait() }()
	return nil
}

func readLine(reader *bufio.Reader) (string, error) {
	line, err := reader.ReadSlice('\n')
	if errors.Is(err, io.EOF) && len(line) != 0 { err = nil }
	if err != nil { return "", err }
	input := strings.TrimSpace(string(line))
	if input == "" { return "", errors.New("输入为空") }
	return input, nil
}

func encoderPath(raw string) (string, error) {
	if raw == "" {
		exe, err := os.Executable()
		if err != nil { return "", errors.New("无法定位本机 Host 安装目录") }
		raw = filepath.Join(filepath.Dir(exe), "ffmpeg.exe")
	}
	if !filepath.IsAbs(raw) || !strings.EqualFold(filepath.Ext(raw), ".exe") {
		return "", errors.New("FFmpeg 必须指定可信本机 .exe 的绝对路径")
	}
	info, err := os.Stat(raw)
	if err != nil || !info.Mode().IsRegular() { return "", errors.New("未找到可信 FFmpeg；将其放在 Host 旁边或设置 MULTILIVE_FFMPEG 的绝对路径") }
	return raw, nil
}
