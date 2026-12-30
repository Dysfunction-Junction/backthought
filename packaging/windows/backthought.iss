; BackThought per-user Windows installation wizard (Inno Setup 6.7.4).
; Built in CI from the already-scanned release bundle directory (D-27).
; Required /D defines passed by packaging/windows/build-installer.mjs:
;   MyAppVersion, MyNumericVersion, MySourceDir, MyOutputDir, MyOutputBaseFilename

#ifndef MyAppVersion
  #error "MyAppVersion must be defined via /DMyAppVersion=..."
#endif
#ifndef MyNumericVersion
  #error "MyNumericVersion must be defined via /DMyNumericVersion=..."
#endif
#ifndef MySourceDir
  #error "MySourceDir must be defined via /DMySourceDir=..."
#endif
#ifndef MyOutputDir
  #error "MyOutputDir must be defined via /DMyOutputDir=..."
#endif
#ifndef MyOutputBaseFilename
  #error "MyOutputBaseFilename must be defined via /DMyOutputBaseFilename=..."
#endif

[Setup]
AppId={{7E4B2F91-6C38-4A5D-9E12-8A4C7B3D5E6F}
AppName=BackThought
AppVersion={#MyAppVersion}
AppVerName=BackThought {#MyAppVersion}
AppPublisher=Dysfunction Junction
AppPublisherURL=https://github.com/Dysfunction-Junction/backthought
AppSupportURL=https://github.com/Dysfunction-Junction/backthought/issues
AppUpdatesURL=https://github.com/Dysfunction-Junction/backthought/releases
VersionInfoVersion={#MyNumericVersion}
VersionInfoProductVersion={#MyNumericVersion}
VersionInfoProductName=BackThought
VersionInfoDescription=BackThought Setup
DefaultDirName={localappdata}\Programs\BackThought
DisableProgramGroupPage=yes
DisableWelcomePage=no
DirExistsWarning=no
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=
ArchitecturesAllowed=x64os
ArchitecturesInstallIn64BitMode=x64os
OutputDir={#MyOutputDir}
OutputBaseFilename={#MyOutputBaseFilename}
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
ChangesEnvironment=yes
CloseApplications=yes
RestartIfNeededByRun=no
UninstallDisplayName=BackThought

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "addtopath"; Description: "Add BackThought command-line tool to your user PATH"
Name: "desktopicon"; Description: "Create a desktop shortcut"; Flags: unchecked

[Files]
Source: "{#MySourceDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{userprograms}\BackThought"; Filename: "{app}\bin\backthought.cmd"; Parameters: "wizard"; WorkingDir: "{userprofile}"; Comment: "Open BackThought setup in your browser"
Name: "{userdesktop}\BackThought"; Filename: "{app}\bin\backthought.cmd"; Parameters: "wizard"; WorkingDir: "{userprofile}"; Comment: "Open BackThought setup in your browser"; Tasks: desktopicon

[Run]
Filename: "{app}\bin\backthought.cmd"; Parameters: "wizard"; WorkingDir: "{userprofile}"; Description: "Launch BackThought Setup in your browser"; Flags: nowait postinstall skipifsilent shellexec

[Code]
function NormalizePathSegment(const S: string): string;
begin
  Result := LowerCase(RemoveBackslashUnlessRoot(Trim(S)));
end;

procedure UpdateUserPath(const TargetDir: string; const Remove: Boolean);
var
  RawPath: string;
  Remainder: string;
  Segment: string;
  NextPath: string;
  TargetNorm: string;
  SepPos: Integer;
  AlreadyPresent: Boolean;
begin
  RawPath := '';
  if not RegQueryStringValue(HKEY_CURRENT_USER, 'Environment', 'Path', RawPath) then
    RawPath := '';

  TargetNorm := NormalizePathSegment(TargetDir);
  Remainder := RawPath;
  NextPath := '';
  AlreadyPresent := False;

  while Length(Remainder) > 0 do
  begin
    SepPos := Pos(';', Remainder);
    if SepPos > 0 then
    begin
      Segment := Copy(Remainder, 1, SepPos - 1);
      Delete(Remainder, 1, SepPos);
    end
    else
    begin
      Segment := Remainder;
      Remainder := '';
    end;

    if Trim(Segment) = '' then
      Continue;

    if NormalizePathSegment(Segment) = TargetNorm then
    begin
      AlreadyPresent := True;
      if Remove then
        Continue;
    end;

    if NextPath <> '' then
      NextPath := NextPath + ';';
    NextPath := NextPath + Segment;
  end;

  if (not Remove) and (not AlreadyPresent) then
  begin
    if NextPath <> '' then
      NextPath := NextPath + ';';
    NextPath := NextPath + TargetDir;
  end;

  if NextPath <> RawPath then
    RegWriteExpandStringValue(HKEY_CURRENT_USER, 'Environment', 'Path', NextPath);
end;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  if (CurStep = ssPostInstall) and WizardIsTaskSelected('addtopath') then
    UpdateUserPath(ExpandConstant('{app}\bin'), False);
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
begin
  if CurUninstallStep = usPostUninstall then
    UpdateUserPath(ExpandConstant('{app}\bin'), True);
end;
