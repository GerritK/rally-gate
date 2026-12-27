; The Windows setup, from the package scripts/package-standalone.js has built:
;   iscc /DVersion=0.5.0 deploy\standalone\setup.iss
; Installs the launcher and a first version for the logged-in user. Newer
; versions are the updater's (docs/deployment-modes.md "Updating"), in a folder
; of their own that only uninstalling touches. Tested by scripts/test-setup.js.
#ifndef Version
  #error Call iscc with /DVersion=0.5.0
#endif
#define Name "rally-gate-" + Version + "-windows-x64"
#define Dist SourcePath + "..\..\dist-standalone"
; Read from the environment as start.js does.
#define ProgramDir "{%LOCALAPPDATA|{localappdata}}\Rally Gate"

[Setup]
; Never change: a newer setup finds the older installation by it.
AppId=RallyGate
AppName=Rally Gate
; No AppVersion and none in the display name: Windows would go on listing the
; first version after every update.
AppVerName=Rally Gate {#Version}
UninstallDisplayName=Rally Gate
UninstallDisplayIcon={app}\Rally Gate.exe
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0
DefaultDirName={userpf}\Rally Gate
DisableDirPage=yes
DisableProgramGroupPage=yes
DisableReadyPage=yes
; It would close a running server; IsRunning asks instead.
CloseApplications=no
SetupIconFile=rally-gate.ico
WizardStyle=modern
WizardImageFile=wizard-large.png
WizardSmallImageFile=wizard-small.png
SolidCompression=yes
OutputDir={#Dist}
OutputBaseFilename=Rally-Gate-Setup-{#Version}

[Languages]
Name: "en"; MessagesFile: "compiler:Default.isl"
Name: "de"; MessagesFile: "compiler:Languages\German.isl"

[CustomMessages]
en.Running=Rally Gate is running. Close its console window first, but not during a rally: that stops the timing.
de.Running=Rally Gate läuft gerade. Bitte zuerst das Konsolenfenster schließen, aber nicht während einer Rallye: Das stoppt die Zeitmessung.

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; Flags: unchecked

[InstallDelete]
; Files the older package had and this one doesn't.
Type: filesandordirs; Name: "{app}\app"

[Files]
; ignoreversion: the exe carries Node's version number, and one with an older
; Node has to replace one with a newer Node, too.
Source: "{#Dist}\{#Name}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs

[Icons]
Name: "{userprograms}\Rally Gate"; Filename: "{app}\Rally Gate.exe"
Name: "{userdesktop}\Rally Gate"; Filename: "{app}\Rally Gate.exe"; Tasks: desktopicon

[Run]
Filename: "{app}\Rally Gate.exe"; Description: "{cm:LaunchProgram,Rally Gate}"; Flags: nowait postinstall skipifsilent

[UninstallDelete]
; Only what the updater writes, by name: the events are in Documents\Rally Gate.
Type: filesandordirs; Name: "{#ProgramDir}\versions"
Type: files; Name: "{#ProgramDir}\current.json"
Type: files; Name: "{#ProgramDir}\current.json.new"
Type: dirifempty; Name: "{#ProgramDir}"

[Code]
// By name, so that it also finds a version the updater installed, a server whose
// launcher was killed, and one started from an unzipped package.
function IsRunning: Boolean;
var
  Wmi: Variant;
begin
  Wmi := CreateOleObject('WbemScripting.SWbemLocator');
  Wmi := Wmi.ConnectServer('.', 'root\cimv2');
  Result := Wmi.ExecQuery('SELECT ProcessId FROM Win32_Process WHERE Name = "Rally Gate.exe"').Count > 0;
end;

function StaysRunning: Boolean;
begin
  Result := IsRunning;
  while Result and (SuppressibleMsgBox(CustomMessage('Running'), mbError, MB_RETRYCANCEL, IDCANCEL) = IDRETRY) do
    Result := IsRunning;
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  if StaysRunning then
    Result := CustomMessage('Running');
end;

function InitializeUninstall: Boolean;
begin
  Result := not StaysRunning;
end;
