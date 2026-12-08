#ifndef PayloadDir
  #error PayloadDir is required
#endif
#ifndef AppVersion
  #error AppVersion is required
#endif
#ifndef AppIcon
  #error AppIcon is required
#endif

[Setup]
AppId={{D519A0C9-881E-40C8-ADDB-44ECD92177A0}
AppName=MultiLive
AppVersion={#AppVersion}
AppPublisher=MultiLive
DefaultDirName={localappdata}\Programs\MultiLive
DefaultGroupName=MultiLive
DisableDirPage=no
UsePreviousAppDir=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0.17763
UninstallDisplayIcon={app}\MultiLive.exe
SetupIconFile={#AppIcon}
CloseApplications=yes
RestartApplications=no
Compression=lzma2
SolidCompression=yes
OutputBaseFilename=MultiLive-Setup

[Languages]
Name: "chinesesimplified"; MessagesFile: "compiler:Languages\ChineseSimplified.isl"

[Files]
Source: "{#PayloadDir}\*"; DestDir: "{app}"; Flags: recursesubdirs createallsubdirs ignoreversion

[Icons]
Name: "{autoprograms}\MultiLive"; Filename: "{app}\MultiLive.exe"; WorkingDir: "{app}"

[Code]
procedure InitializeWizard;
begin
  WizardForm.SelectDirLabel.Caption := '选择 MultiLive 的安装位置。你可以输入路径，或点击“浏览”选择其他目录。';
end;

function NextButtonClick(CurPageID: Integer): Boolean;
var
  PreviousDir: String;
begin
  Result := True;
  if (CurPageID <> wpSelectDir) or WizardSilent then
    Exit;
  PreviousDir := GetPreviousData('InstallDirectory', '');
  if (PreviousDir <> '') and (CompareText(RemoveBackslashUnlessRoot(PreviousDir), RemoveBackslashUnlessRoot(WizardDirValue)) <> 0) then
    Result := SuppressibleMsgBox('本次将安装到新目录。旧目录内的文件不会自动删除；如需清理，请先退出安装，再卸载旧版本。是否继续安装到新目录？', mbConfirmation, MB_YESNO, IDNO) = IDYES;
end;

procedure RegisterPreviousData(PreviousDataKey: Integer);
begin
  SetPreviousData(PreviousDataKey, 'InstallDirectory', ExpandConstant('{app}'));
end;
