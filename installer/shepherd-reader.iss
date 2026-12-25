; Shepherd Reader - installer script (Inno Setup 6)
; Build:  "%LOCALAPPDATA%\Programs\Inno Setup 6\ISCC.exe" shepherd-reader.iss
;
; Per-user install (no admin prompt), same as its siblings. Unlike them, ALL user data
; (library index, covers, page cache, settings, annotations) lives in
; %APPDATA%\Shepherd Reader - never next to the exe - so an update or reinstall can
; never lose a 2,000-book library.

#define AppName        "Shepherd Reader"
#define AppVersion     "1.0.2"
#define AppPublisher   "Shepherd"
#define AppExeName     "ShepherdReader.exe"

[Setup]
AppId={{9E4C1A73-52B8-4D6F-A0C9-7F31E8B45D2A}
AppName={#AppName}
AppVersion={#AppVersion}
AppVerName={#AppName} {#AppVersion}
AppPublisher={#AppPublisher}
VersionInfoVersion={#AppVersion}
DefaultDirName={localappdata}\Programs\{#AppName}
DefaultGroupName={#AppName}
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
MinVersion=10.0.17763
OutputDir=..\dist
OutputBaseFilename=Shepherd-Reader-Setup
SetupIconFile=payload\app.ico
UninstallDisplayIcon={app}\{#AppExeName}
UninstallDisplayName={#AppName}
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
AppMutex=ShepherdReader_SingleInstance_v1
CloseApplications=yes
InfoAfterFile=payload\README.txt

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "Create a &desktop shortcut"; GroupDescription: "Shortcuts:"; Flags: unchecked
; EPUB and comics are checked by default. PDF is NOT: Shepherd PDF already claims that
; extension, and silently competing with a sibling app would be rude.
Name: "assocbook";  Description: "Add to the ""Open with"" list for &EPUB and comic files (.epub, .cbz, .cbr, .cb7)"; GroupDescription: "File associations:"
Name: "assocpdf";   Description: "Also add for &PDF files (Shepherd PDF already handles these)"; GroupDescription: "File associations:"; Flags: unchecked

[Files]
Source: "payload\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autoprograms}\{#AppName}"; Filename: "{app}\{#AppExeName}"
Name: "{autodesktop}\{#AppName}";  Filename: "{app}\{#AppExeName}"; Tasks: desktopicon

[Registry]
; One ProgID per format so each shows a sensible type name under "Open with". Windows 11
; keeps the real default in a hash-protected UserChoice key no installer may write, so the
; final "always use this app" stays one deliberate click by the user.

; --- EPUB ---
Root: HKCU; Subkey: "Software\Classes\ShepherdReader.epub"; ValueType: string; ValueData: "EPUB Book"; Flags: uninsdeletekey; Tasks: assocbook
Root: HKCU; Subkey: "Software\Classes\ShepherdReader.epub\DefaultIcon"; ValueType: string; ValueData: "{app}\{#AppExeName},0"; Tasks: assocbook
Root: HKCU; Subkey: "Software\Classes\ShepherdReader.epub\shell\open"; ValueType: string; ValueName: "FriendlyAppName"; ValueData: "{#AppName}"; Tasks: assocbook
Root: HKCU; Subkey: "Software\Classes\ShepherdReader.epub\shell\open\command"; ValueType: string; ValueData: """{app}\{#AppExeName}"" ""%1"""; Tasks: assocbook
Root: HKCU; Subkey: "Software\Classes\.epub\OpenWithProgids"; ValueType: none; ValueName: "ShepherdReader.epub"; Flags: uninsdeletevalue; Tasks: assocbook

; --- comics (one ProgID shared by the three archive flavours) ---
Root: HKCU; Subkey: "Software\Classes\ShepherdReader.comic"; ValueType: string; ValueData: "Comic Book Archive"; Flags: uninsdeletekey; Tasks: assocbook
Root: HKCU; Subkey: "Software\Classes\ShepherdReader.comic\DefaultIcon"; ValueType: string; ValueData: "{app}\{#AppExeName},0"; Tasks: assocbook
Root: HKCU; Subkey: "Software\Classes\ShepherdReader.comic\shell\open"; ValueType: string; ValueName: "FriendlyAppName"; ValueData: "{#AppName}"; Tasks: assocbook
Root: HKCU; Subkey: "Software\Classes\ShepherdReader.comic\shell\open\command"; ValueType: string; ValueData: """{app}\{#AppExeName}"" ""%1"""; Tasks: assocbook
Root: HKCU; Subkey: "Software\Classes\.cbz\OpenWithProgids"; ValueType: none; ValueName: "ShepherdReader.comic"; Flags: uninsdeletevalue; Tasks: assocbook
Root: HKCU; Subkey: "Software\Classes\.cbr\OpenWithProgids"; ValueType: none; ValueName: "ShepherdReader.comic"; Flags: uninsdeletevalue; Tasks: assocbook
Root: HKCU; Subkey: "Software\Classes\.cb7\OpenWithProgids"; ValueType: none; ValueName: "ShepherdReader.comic"; Flags: uninsdeletevalue; Tasks: assocbook

; --- PDF (opt-in only) ---
Root: HKCU; Subkey: "Software\Classes\ShepherdReader.pdf"; ValueType: string; ValueData: "PDF Document"; Flags: uninsdeletekey; Tasks: assocpdf
Root: HKCU; Subkey: "Software\Classes\ShepherdReader.pdf\DefaultIcon"; ValueType: string; ValueData: "{app}\{#AppExeName},0"; Tasks: assocpdf
Root: HKCU; Subkey: "Software\Classes\ShepherdReader.pdf\shell\open"; ValueType: string; ValueName: "FriendlyAppName"; ValueData: "{#AppName}"; Tasks: assocpdf
Root: HKCU; Subkey: "Software\Classes\ShepherdReader.pdf\shell\open\command"; ValueType: string; ValueData: """{app}\{#AppExeName}"" ""%1"""; Tasks: assocpdf
Root: HKCU; Subkey: "Software\Classes\.pdf\OpenWithProgids"; ValueType: none; ValueName: "ShepherdReader.pdf"; Flags: uninsdeletevalue; Tasks: assocpdf

; show up in Settings > Default apps
Root: HKCU; Subkey: "Software\ShepherdReader\Capabilities"; ValueType: string; ValueName: "ApplicationName"; ValueData: "{#AppName}"; Flags: uninsdeletekey; Tasks: assocbook
Root: HKCU; Subkey: "Software\ShepherdReader\Capabilities"; ValueType: string; ValueName: "ApplicationDescription"; ValueData: "A fast, offline reader for books and comics - PDF, EPUB, CBZ and CBR."; Tasks: assocbook
Root: HKCU; Subkey: "Software\ShepherdReader\Capabilities"; ValueType: string; ValueName: "ApplicationIcon"; ValueData: "{app}\{#AppExeName},0"; Tasks: assocbook
Root: HKCU; Subkey: "Software\ShepherdReader\Capabilities\FileAssociations"; ValueType: string; ValueName: ".epub"; ValueData: "ShepherdReader.epub"; Tasks: assocbook
Root: HKCU; Subkey: "Software\ShepherdReader\Capabilities\FileAssociations"; ValueType: string; ValueName: ".cbz"; ValueData: "ShepherdReader.comic"; Tasks: assocbook
Root: HKCU; Subkey: "Software\ShepherdReader\Capabilities\FileAssociations"; ValueType: string; ValueName: ".cbr"; ValueData: "ShepherdReader.comic"; Tasks: assocbook
Root: HKCU; Subkey: "Software\ShepherdReader\Capabilities\FileAssociations"; ValueType: string; ValueName: ".cb7"; ValueData: "ShepherdReader.comic"; Tasks: assocbook
Root: HKCU; Subkey: "Software\ShepherdReader\Capabilities\FileAssociations"; ValueType: string; ValueName: ".pdf"; ValueData: "ShepherdReader.pdf"; Tasks: assocpdf
Root: HKCU; Subkey: "Software\RegisteredApplications"; ValueType: string; ValueName: "{#AppName}"; ValueData: "Software\ShepherdReader\Capabilities"; Flags: uninsdeletevalue; Tasks: assocbook

[Run]
; runasoriginaluser so the app comes back as the user (not elevated); NO skipifsilent, so a
; silent update (triggered from the in-app "Update now") relaunches the app after installing.
Filename: "{app}\{#AppExeName}"; Description: "Launch {#AppName}"; Flags: nowait postinstall runasoriginaluser

[UninstallDelete]
; only what the app generates inside its own install folder. The library index, covers and
; reading positions live in %APPDATA%\Shepherd Reader and are deliberately left alone -
; see the uninstall prompt in [Code] below.
Type: filesandordirs; Name: "{app}\webview2profile"
Type: dirifempty; Name: "{app}"

[Code]
function WebView2Installed(): Boolean;
var
  v: String;
begin
  Result := False;
  if RegQueryStringValue(HKLM, 'SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}', 'pv', v) then
    Result := (v <> '') and (v <> '0.0.0.0');
  if not Result then
    if RegQueryStringValue(HKLM, 'SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}', 'pv', v) then
      Result := (v <> '') and (v <> '0.0.0.0');
  if not Result then
    if RegQueryStringValue(HKCU, 'Software\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}', 'pv', v) then
      Result := (v <> '') and (v <> '0.0.0.0');
end;

function InitializeSetup(): Boolean;
var
  ec: Integer;
begin
  Result := True;
  if not WebView2Installed() then
  begin
    if MsgBox('Shepherd Reader needs the Microsoft Edge WebView2 runtime, which does not look like it is installed on this PC.' + #13#10#13#10 +
              'It is a free Microsoft component that comes built into Windows 11.' + #13#10#13#10 +
              'Open the download page now? (Install it, then run this setup again.)',
              mbConfirmation, MB_YESNO) = IDYES then
    begin
      ShellExec('open', 'https://go.microsoft.com/fwlink/p/?LinkId=2124703', '', '', SW_SHOW, ewNoWait, ec);
      Result := False;
    end;
  end;
end;

// Uninstall never silently discards a library. Ask, and default to keeping it.
procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  dataDir: String;
begin
  if CurUninstallStep = usPostUninstall then
  begin
    dataDir := ExpandConstant('{userappdata}\Shepherd Reader');
    if DirExists(dataDir) then
      if MsgBox('Also delete your library index, covers, reading positions and bookmarks?' + #13#10#13#10 +
                dataDir + #13#10#13#10 +
                'Your actual book files are never touched. Choose No to keep this data for a future reinstall.',
                mbConfirmation, MB_YESNO or MB_DEFBUTTON2) = IDYES then
        DelTree(dataDir, True, True, True);
  end;
end;
