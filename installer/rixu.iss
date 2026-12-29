; 日序 · Windows 安装包（Inno Setup 6）
; 说明：与 Campus Fly 类似，安装包本身不做商业签名，用户首次运行安装包时
; Windows SmartScreen 可能提示一次“仍要运行”。安装后创建开始菜单/桌面快捷方式和卸载项。

#define MyAppName "日序"
#define MyAppFullName "日序 · 每日安排备忘录"
#define MyAppVersion "1.0.2"
#define MyAppPublisher "日序"
#define MyAppExeName "日序.exe"
#define MyAppId "{{A5C741B0-3F4E-4BFA-9A0E-7E4D5E7D2A11}"

[Setup]
AppId={#MyAppId}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppVerName={#MyAppFullName} {#MyAppVersion}
AppPublisher={#MyAppPublisher}
AppComments=本机每日安排与独立提醒清单；数据只保存在本机。
VersionInfoVersion=1.0.2.0
VersionInfoProductName={#MyAppName}
VersionInfoDescription={#MyAppFullName} 安装程序
DefaultDirName={localappdata}\Programs\Rixu
DefaultGroupName={#MyAppName}
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
OutputDir=..\dist
OutputBaseFilename=Rixu-Setup-1.0.2
SetupIconFile=..\icons\app.ico
UninstallDisplayIcon={app}\{#MyAppExeName}
UninstallDisplayName={#MyAppFullName}
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
MinVersion=10.0
CloseApplications=yes
RestartApplications=no
UsePreviousAppDir=yes
UsePreviousGroup=yes

[Languages]
Name: "chinesesimplified"; MessagesFile: "compiler:Languages\ChineseSimplified.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: checkedonce

[Files]
Source: "..\{#MyAppExeName}"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\README.md"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\示例清单.txt"; DestDir: "{app}"; Flags: ignoreversion

[Icons]
Name: "{group}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; WorkingDir: "{app}"; IconFilename: "{app}\{#MyAppExeName}"; Comment: "{#MyAppFullName}"
Name: "{group}\卸载 {#MyAppName}"; Filename: "{uninstallexe}"; Comment: "卸载 {#MyAppFullName}"
Name: "{autodesktop}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; WorkingDir: "{app}"; IconFilename: "{app}\{#MyAppExeName}"; Comment: "{#MyAppFullName}"; Tasks: desktopicon

[Registry]
; 登录后托盘常驻（--background 不弹窗口）；卸载时移除，不影响用户数据
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: string; ValueName: "Rixu"; ValueData: """{app}\{#MyAppExeName}"" --background"; Flags: uninsdeletevalue

[Run]
Filename: "{app}\{#MyAppExeName}"; Description: "{cm:LaunchProgram,{#MyAppName}}"; Flags: nowait postinstall skipifsilent
