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
; Never the install.ps1 root (Programs\BackThought): the two installers share no files (A-68).
DefaultDirName={localappdata}\Programs\BackThoughtApp
; Folder page on a first install only; upgrades and repairs stay in the registered folder.
DisableDirPage=auto
UsePreviousAppDir=yes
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
; Drawn in backthought.svg.
SetupIconFile=backthought.ico
UninstallDisplayIcon={app}\bin\backthought.ico

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "addtopath"; Description: "Add BackThought command-line tool to your user PATH"
Name: "desktopicon"; Description: "Create a desktop shortcut"

[Files]
; The new file list, readable by [Code] before anything is copied.
Source: "{#MySourceDir}\MANIFEST.sha256"; Flags: dontcopy
Source: "{#MySourceDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

; No [Icons] section: it would overwrite, and at uninstall delete, a BackThought shortcut that the user made.
; [Code] creates the shortcuts and records them (CreateOwnedShortcut).

[Run]
Filename: "{app}\bin\backthought.cmd"; Parameters: "wizard"; WorkingDir: "{%USERPROFILE}"; Description: "Launch BackThought Setup in your browser"; Flags: nowait postinstall skipifsilent shellexec

[Code]
const
  UninstallKey = 'Software\Microsoft\Windows\CurrentVersion\Uninstall\{7E4B2F91-6C38-4A5D-9E12-8A4C7B3D5E6F}_is1';
  SetupKeyParent = 'Software\BackThought';
  SetupKey = 'Software\BackThought\Setup';
  OwnedPathValue = 'OwnedPathEntry';
  // Exists if there was no user PATH before this setup added its entry.
  PathCreatedValue = 'PathCreated';
  // Each shortcut has two values: this name (full path) and this name + 'SHA256' (its content).
  StartMenuValue = 'StartMenuShortcut';
  DesktopValue = 'DesktopShortcut';
  EnvironmentKey = 'Environment';
  ManifestName = 'MANIFEST.sha256';
  // The files that build-installer.mjs adds to the bundle. The manifest does not list them.
  GeneratedLauncher = 'bin/backthought.cmd';
  GeneratedIcon = 'bin/backthought.ico';
  AttrReparsePoint = $400;
  InvalidAttributes = $FFFFFFFF;
  ErrorSuccess = 0;
  ErrorFileNotFound = 2;
  ErrorPathNotFound = 3;
  HkcuHandle = $80000001;
  // Any registry type, without expanding %VAR%.
  RrfAnyNoExpand = $1000FFFF;
  VaultNote = 'Your vault is not affected.';

  ValueMissing = 0;
  ValueReadable = 1;
  ValueUnreadable = 2;

  RegSz = 1;
  RegExpandSz = 2;

  UpdateFailed = -1;
  UpdateNotNeeded = 0;
  UpdateDone = 1;

var
  // Lower-case relative paths, sorted. OldManifest is read before copying because copying replaces the file.
  OldManifest, NewManifest: TStringList;
  ScriptNoticeShown: Boolean;
  PathCleanupFailed: Boolean;
  // For the messages: a PATH entry without a record, and lists of shortcut files.
  PathLeftover, ShortcutsSkipped, ShortcutsLeftover, ShortcutsNotRemoved: String;

// The preprocessor adds the at sign, because the identifier scan takes name + at sign + DLL for an email address.
#define At "@"
function GetFileAttributes(lpFileName: String): Cardinal;
  external 'GetFileAttributesW{#At}kernel32.dll stdcall';
// Only the return code and the type are used, so the two data pointers are always 0.
function RegGetValue(Key: Cardinal; SubKey, ValueName: String; Flags: Cardinal; var Kind: Cardinal; DataOut, SizeOut: Cardinal): Integer;
  external 'RegGetValueW{#At}advapi32.dll stdcall';

// ---------- Paths ----------

// Long and 8.3 spellings of one folder give one result. Always ends in a backslash.
function CanonicalDir(const Dir: String): String;
var
  Base, Parent, Rest: String;
begin
  Base := RemoveBackslashUnlessRoot(ExpandFileName(Trim(Dir)));
  Rest := '';
  while not DirExists(Base) do
  begin
    Parent := ExtractFileDir(Base);
    if (Parent = '') or (Parent = Base) then
      Break;
    Rest := AddBackslash(ExtractFileName(Base)) + Rest;
    Base := Parent;
  end;
  Result := AnsiLowercase(AddBackslash(GetShortName(Base)) + Rest);
end;

function ScriptInstallRoot: String;
begin
  Result := ExpandConstant('{localappdata}\Programs\BackThought');
end;

function ManifestPathToFile(const AppDir, RelPath: String): String;
var
  Native: String;
begin
  Native := RelPath;
  StringChangeEx(Native, '/', '\', True);
  Result := AddBackslash(AppDir) + Native;
end;

// An unreadable folder counts as not empty.
function IsEmptyDir(const Dir: String): Boolean;
var
  FindRec: TFindRec;
begin
  Result := False;
  if FindFirst(AddBackslash(Dir) + '*', FindRec) then
  begin
    try
      Result := True;
      repeat
        if (FindRec.Name <> '.') and (FindRec.Name <> '..') then
        begin
          Result := False;
          Break;
        end;
      until not FindNext(FindRec);
    finally
      FindClose(FindRec);
    end;
  end;
end;

// True only if Windows says that nothing has this name. False if that is not certain.
function IsAbsent(const Path: String): Boolean;
var
  ErrorCode: Integer;
begin
  Result := False;
  if GetFileAttributes(Path) = InvalidAttributes then
  begin
    ErrorCode := DLLGetLastError;
    Result := (ErrorCode = ErrorFileNotFound) or (ErrorCode = ErrorPathNotFound);
    if not Result then
      Log('Could not inspect (error ' + IntToStr(ErrorCode) + '): ' + Path);
  end;
end;

// True for a link or junction, and for anything that exists but cannot be inspected.
function IsUnsafePath(const Path: String): Boolean;
var
  Attributes: Cardinal;
begin
  Attributes := GetFileAttributes(Path);
  if Attributes <> InvalidAttributes then
    Result := (Attributes and AttrReparsePoint) <> 0
  else
    Result := not IsAbsent(Path);
end;

// The file, or the folder between it and AppDir, that is unsafe. Empty if there is none.
function FindUnsafePart(const AppDir, RelPath: String): String;
var
  Cur, Stop: String;
begin
  Result := '';
  Stop := RemoveBackslashUnlessRoot(AppDir);
  Cur := ManifestPathToFile(AppDir, RelPath);
  while Length(Cur) > Length(Stop) do
  begin
    if IsUnsafePath(Cur) then
    begin
      Result := Cur;
      Exit;
    end;
    Cur := ExtractFileDir(Cur);
  end;
end;

// ---------- SemVer 2.0 precedence ----------

function TakePart(var S: String; const Separator: String): String;
var
  P: Integer;
begin
  P := Pos(Separator, S);
  if P = 0 then
  begin
    Result := S;
    S := '';
  end
  else
  begin
    Result := Copy(S, 1, P - 1);
    Delete(S, 1, P);
  end;
end;

function IsDigits(const S: String): Boolean;
var
  I: Integer;
begin
  Result := S <> '';
  for I := 1 to Length(S) do
    if (S[I] < '0') or (S[I] > '9') then
      Result := False;
end;

function IsNumericIdentifier(const S: String): Boolean;
begin
  Result := IsDigits(S) and ((S = '0') or (S[1] <> '0'));
end;

function IsPrereleaseIdentifier(const S: String): Boolean;
var
  I: Integer;
  C: Char;
begin
  Result := S <> '';
  for I := 1 to Length(S) do
  begin
    C := S[I];
    if not (((C >= '0') and (C <= '9')) or ((C >= 'a') and (C <= 'z')) or ((C >= 'A') and (C <= 'Z')) or (C = '-')) then
      Result := False;
  end;
  if IsDigits(S) and not IsNumericIdentifier(S) then
    Result := False;
end;

// Splits "1.2.3-pre.4" into its core and prerelease. False if it is not valid SemVer.
// Build metadata ("+build") is refused too, because release tags never use it.
function SplitVersion(const Version: String; var Core, Pre: String): Boolean;
var
  Rest: String;
  I: Integer;
  HasPre: Boolean;
begin
  Result := False;
  Pre := Version;
  HasPre := Pos('-', Pre) > 0;
  Core := TakePart(Pre, '-');

  Rest := Core;
  for I := 1 to 3 do
    if not IsNumericIdentifier(TakePart(Rest, '.')) then
      Exit;
  if (Rest <> '') or (Core[Length(Core)] = '.') then
    Exit;

  if HasPre then
  begin
    if (Pre = '') or (Pre[Length(Pre)] = '.') then
      Exit;
    Rest := Pre;
    while Rest <> '' do
      if not IsPrereleaseIdentifier(TakePart(Rest, '.')) then
        Exit;
  end;
  Result := True;
end;

// Numbers have no leading zeros, so length then ordinal order is numeric order, at any size.
function CompareNumericIdentifiers(const A, B: String): Integer;
begin
  if Length(A) <> Length(B) then
    Result := Length(A) - Length(B)
  else
    Result := CompareStr(A, B);
end;

function CompareIdentifiers(const A, B: String): Integer;
begin
  if IsDigits(A) and IsDigits(B) then
    Result := CompareNumericIdentifiers(A, B)
  else if IsDigits(A) then
    Result := -1
  else if IsDigits(B) then
    Result := 1
  else
    Result := CompareStr(A, B);
end;

// Below zero if A is older than B. The parts must come from SplitVersion.
function CompareVersions(CoreA, PreA, CoreB, PreB: String): Integer;
var
  I: Integer;
begin
  Result := 0;
  for I := 1 to 3 do
  begin
    Result := CompareNumericIdentifiers(TakePart(CoreA, '.'), TakePart(CoreB, '.'));
    if Result <> 0 then
      Exit;
  end;
  // A release is newer than its own prereleases.
  if (PreA = '') and (PreB <> '') then
    Result := 1
  else if (PreA <> '') and (PreB = '') then
    Result := -1;
  while (Result = 0) and ((PreA <> '') or (PreB <> '')) do
  begin
    if PreA = '' then
      Result := -1
    else if PreB = '' then
      Result := 1
    else
      Result := CompareIdentifiers(TakePart(PreA, '.'), TakePart(PreB, '.'));
  end;
end;

// ---------- Manifests ----------

function IsSafeRelPath(const RelPath: String): Boolean;
var
  I: Integer;
  Rest, Part: String;
begin
  Result := False;
  if (RelPath = '') or (RelPath[Length(RelPath)] = '/') then
    Exit;
  for I := 1 to Length(RelPath) do
    if (Ord(RelPath[I]) < 32) or (Ord(RelPath[I]) > 126) or (Pos(RelPath[I], '\:*?"<>|') > 0) then
      Exit;
  Rest := RelPath;
  while Rest <> '' do
  begin
    Part := TakePart(Rest, '/');
    // The last test also rejects ".", ".." and names that Windows would shorten.
    if (Part = '') or (Part[Length(Part)] = '.') or (Part[Length(Part)] = ' ') then
      Exit;
  end;
  Result := True;
end;

function IsLowerHex(const S: String): Boolean;
var
  I: Integer;
begin
  Result := True;
  for I := 1 to Length(S) do
    if Pos(S[I], '0123456789abcdef') = 0 then
      Result := False;
end;

// False if the file cannot be read, is empty, or has any malformed or unsafe line.
function LoadManifest(const FileName: String; const List: TStringList): Boolean;
var
  Raw: AnsiString;
  Lines: TStringList;
  Line, RelPath: String;
  I: Integer;
begin
  Result := False;
  List.Clear;
  if not LoadStringFromFile(FileName, Raw) then
    Exit;
  Lines := TStringList.Create;
  try
    Lines.Text := String(Raw);
    for I := 0 to Lines.Count - 1 do
    begin
      Line := Lines[I];
      if Line = '' then
        Continue;
      RelPath := Copy(Line, 67, Length(Line));
      if (Length(Line) < 67) or (Copy(Line, 65, 2) <> '  ') or (not IsLowerHex(Copy(Line, 1, 64)))
        or (not IsSafeRelPath(RelPath)) then
        Exit;
      List.Add(LowerCase(RelPath));
    end;
    Result := List.Count > 0;
  finally
    Lines.Free;
  end;
end;

// ---------- Checks before any file is written ----------

// The registered folder of this AppId. If that folder is gone or empty, nothing is installed:
// "uninstall first" would be a dead end, because the uninstaller is gone too.
function FindInstalledDir(var Dir: String): Boolean;
begin
  Result := RegQueryStringValue(HKEY_CURRENT_USER, UninstallKey, 'InstallLocation', Dir)
    and (Dir <> '') and DirExists(Dir) and not IsEmptyDir(Dir);
end;

function CheckDestination(const Dir: String): String;
var
  InstalledDir: String;
begin
  Result := '';
  if Pos(CanonicalDir(ScriptInstallRoot), CanonicalDir(Dir)) = 1 then
    Result := 'This folder belongs to a BackThought installation made with install.ps1:' + #13#10 + Dir + #13#10#13#10
      + 'Choose a different folder. Nothing was changed.'
  else if FindInstalledDir(InstalledDir) then
  begin
    if CanonicalDir(InstalledDir) <> CanonicalDir(Dir) then
      Result := 'BackThought is already installed in another folder:' + #13#10 + InstalledDir + #13#10#13#10
        + 'To move it, uninstall BackThought first in Windows Settings -> Apps, then run this setup again. '
        + VaultNote + ' Nothing was changed.';
  end
  else if FileExists(Dir) or (DirExists(Dir) and not IsEmptyDir(Dir)) then
    Result := 'This folder is not empty, and BackThought will not install over files it does not own:' + #13#10 + Dir + #13#10#13#10
      + 'Choose a new or empty folder. Nothing was changed.';
end;

function CheckInstalledVersion: String;
var
  Installed, InstalledCore, InstalledPre, NewCore, NewPre: String;
begin
  Result := '';
  if not SplitVersion('{#MyAppVersion}', NewCore, NewPre) then
    Result := 'This setup file has an invalid version number. Nothing was changed.'
  else if not RegQueryStringValue(HKEY_CURRENT_USER, UninstallKey, 'DisplayVersion', Installed)
    or not SplitVersion(Installed, InstalledCore, InstalledPre) then
    Result := 'The version of the installed BackThought could not be read. '
      + 'Uninstall BackThought first in Windows Settings -> Apps, then run this setup again. '
      + VaultNote + ' Nothing was changed.'
  else if CompareVersions(NewCore, NewPre, InstalledCore, InstalledPre) < 0 then
    Result := 'A newer BackThought is already installed (' + Installed + '). This setup file is {#MyAppVersion}.' + #13#10#13#10
      + 'To go back to the older version, uninstall BackThought first in Windows Settings -> Apps, then run this setup again. '
      + VaultNote + ' Nothing was changed.';
end;

function CollisionMessage(const FileName: String): String;
begin
  Result := 'This file is in the BackThought folder but was not installed by BackThought:' + #13#10 + FileName + #13#10#13#10
    + 'This version needs that name. Move or rename your file, then run this setup again. Nothing was changed.';
end;

// The files that every wizard version installs and that no manifest lists.
procedure AddUnlistedFiles(const List: TStringList);
begin
  List.Add(LowerCase(ManifestName));
  List.Add(GeneratedLauncher);
  List.Add(GeneratedIcon);
end;

// Every new file must land on nothing, or on a file of the installed version, and never behind a link.
function CheckCollisions(const AppDir: String): String;
var
  CheckedDirs: TStringList;
  RelPath, FileName, Parent, Unsafe: String;
  I: Integer;
begin
  Result := '';
  CheckedDirs := TStringList.Create;
  try
    CheckedDirs.Sorted := True;
    for I := 0 to NewManifest.Count - 1 do
    begin
      RelPath := NewManifest[I];
      FileName := ManifestPathToFile(AppDir, RelPath);
      Unsafe := FindUnsafePart(AppDir, RelPath);
      if Unsafe <> '' then
      begin
        Result := 'This item in the BackThought folder is a link or junction, or it cannot be read:' + #13#10 + Unsafe + #13#10#13#10
          + 'Setup could overwrite files outside the BackThought folder. Remove the link or fix the access, then run this setup again. Nothing was changed.';
        Exit;
      end;
      if DirExists(FileName) or (FileExists(FileName) and (OldManifest.IndexOf(RelPath) < 0)) then
      begin
        Result := CollisionMessage(FileName);
        Exit;
      end;
      // A file that sits where a folder is needed blocks the copy too.
      Parent := ExtractFileDir(FileName);
      while (Length(Parent) > Length(AppDir)) and (CheckedDirs.IndexOf(Parent) < 0) do
      begin
        if FileExists(Parent) then
        begin
          Result := CollisionMessage(Parent);
          Exit;
        end;
        CheckedDirs.Add(Parent);
        Parent := ExtractFileDir(Parent);
      end;
    end;
  finally
    CheckedDirs.Free;
  end;
end;

function CheckUpgrade(const AppDir: String): String;
begin
  Result := CheckInstalledVersion;
  if Result <> '' then
    Exit;
  ExtractTemporaryFile(ManifestName);
  if not LoadManifest(ExpandConstant('{tmp}\') + ManifestName, NewManifest) then
    Result := 'The file list inside this setup file could not be read. Download the setup file again. Nothing was changed.'
  else if not LoadManifest(AddBackslash(AppDir) + ManifestName, OldManifest) then
    Result := 'The file list of the installed BackThought is missing or damaged:' + #13#10 + AddBackslash(AppDir) + ManifestName + #13#10#13#10
      + 'Setup cannot tell which files are yours. Uninstall BackThought first in Windows Settings -> Apps, then run this setup again. '
      + VaultNote + ' Nothing was changed.'
  else
  begin
    AddUnlistedFiles(NewManifest);
    AddUnlistedFiles(OldManifest);
    Result := CheckCollisions(AppDir);
  end;
end;

// ---------- Obsolete files ----------

procedure RemoveObsoleteFiles(const AppDir: String);
var
  RelPath, FileName, Dir: String;
  I, Failed: Integer;
begin
  Failed := 0;
  for I := 0 to OldManifest.Count - 1 do
  begin
    RelPath := OldManifest[I];
    if NewManifest.IndexOf(RelPath) >= 0 then
      Continue;
    FileName := ManifestPathToFile(AppDir, RelPath);
    if not FileExists(FileName) then
      Continue;
    if FindUnsafePart(AppDir, RelPath) <> '' then
    begin
      Log('Obsolete file skipped (link, junction or unreadable item in its path): ' + FileName);
      Continue;
    end;
    if not DeleteFile(FileName) then
    begin
      Log('Obsolete file could not be deleted: ' + FileName);
      Failed := Failed + 1;
      Continue;
    end;
    Log('Obsolete file deleted: ' + FileName);
    // RemoveDir only removes an empty folder.
    Dir := ExtractFileDir(FileName);
    while (Length(Dir) > Length(AppDir)) and RemoveDir(Dir) do
      Dir := ExtractFileDir(Dir);
  end;
  if (Failed > 0) and not WizardSilent then
    SuppressibleMsgBox(IntToStr(Failed) + ' file(s) of the previous BackThought version could not be deleted.' + #13#10#13#10
      + 'BackThought is installed. For a clean copy, close BackThought, uninstall it in Windows Settings -> Apps, and run this setup again. '
      + VaultNote, mbInformation, MB_OK, IDOK);
end;

// ---------- User PATH ----------

function NormalizePathSegment(const S: String): String;
begin
  Result := AnsiLowercase(RemoveBackslashUnlessRoot(Trim(S)));
end;

// Only "value not found" means missing. Any other error, and any type that is not text, means unreadable.
function ReadRegText(const SubKey, ValueName: String; var Value: String; var Kind: Cardinal): Integer;
var
  ErrorCode: Integer;
begin
  Result := ValueUnreadable;
  Value := '';
  Kind := 0;
  ErrorCode := RegGetValue(HkcuHandle, SubKey, ValueName, RrfAnyNoExpand, Kind, 0, 0);
  if ErrorCode = ErrorFileNotFound then
    Result := ValueMissing
  else if (ErrorCode = ErrorSuccess) and ((Kind = RegSz) or (Kind = RegExpandSz))
    and RegQueryStringValue(HKEY_CURRENT_USER, SubKey, ValueName, Value) then
    Result := ValueReadable
  else
    Log('Registry value could not be read (error ' + IntToStr(ErrorCode) + ', type ' + IntToStr(Kind) + '): ' + SubKey + ', ' + ValueName);
end;

function HasPathSegment(const RawPath, Entry: String): Boolean;
var
  Rest: String;
begin
  Result := False;
  Rest := RawPath;
  while (Rest <> '') and not Result do
    Result := NormalizePathSegment(TakePart(Rest, ';')) = NormalizePathSegment(Entry);
end;

// Cuts the last segment that is exactly Entry, with one separator. Every other character stays.
function CutPathSegment(var Value: String; const Entry: String): Boolean;
var
  Start, I, Found: Integer;
begin
  Found := 0;
  Start := 1;
  for I := 1 to Length(Value) + 1 do
    if (I > Length(Value)) or (Value[I] = ';') then
    begin
      if Copy(Value, Start, I - Start) = Entry then
        Found := Start;
      Start := I + 1;
    end;
  Result := Found > 0;
  if Found > 1 then
    Delete(Value, Found - 1, Length(Entry) + 1)
  else if Found = 1 then
    Delete(Value, 1, Length(Entry) + 1);
end;

// Adds or removes one entry and keeps the registry type. An unreadable PATH is never written.
// CreatedPath: set when adding creates the value; pass it when removing, and an empty value is deleted again.
function UpdateUserPath(const Entry: String; const Remove: Boolean; var CreatedPath: Boolean): Integer;
var
  RawPath, NextPath, Again: String;
  State, Attempt: Integer;
  Kind, KindAgain: Cardinal;
  Written: Boolean;
begin
  Result := UpdateFailed;
  for Attempt := 1 to 3 do
  begin
    State := ReadRegText(EnvironmentKey, 'Path', RawPath, Kind);
    if State = ValueUnreadable then
      Exit;
    NextPath := RawPath;
    if Remove then
    begin
      if not CutPathSegment(NextPath, Entry) then
      begin
        Result := UpdateNotNeeded;
        Exit;
      end;
    end
    else
    begin
      if HasPathSegment(RawPath, Entry) then
      begin
        Result := UpdateNotNeeded;
        Exit;
      end;
      if RawPath = '' then
        NextPath := Entry
      else
        NextPath := RawPath + ';' + Entry;
    end;
    // Another program may have changed PATH since the first read.
    if (ReadRegText(EnvironmentKey, 'Path', Again, KindAgain) = State) and (Again = RawPath) and (KindAgain = Kind) then
    begin
      if Remove and CreatedPath and (NextPath = '') then
        Written := RegDeleteValue(HKEY_CURRENT_USER, EnvironmentKey, 'Path')
      else if Kind = RegSz then
        Written := RegWriteStringValue(HKEY_CURRENT_USER, EnvironmentKey, 'Path', NextPath)
      else
        Written := RegWriteExpandStringValue(HKEY_CURRENT_USER, EnvironmentKey, 'Path', NextPath);
      if Written then
      begin
        Result := UpdateDone;
        if not Remove then
          CreatedPath := State = ValueMissing;
      end;
      Exit;
    end;
  end;
end;

// ---------- Ownership records ----------

function ReadRecord(const ValueName: String; var Value: String): Integer;
var
  Kind: Cardinal;
begin
  Result := ReadRegText(SetupKey, ValueName, Value, Kind);
end;

// True only if the record is gone.
function DeleteRecord(const ValueName: String): Boolean;
var
  Value: String;
begin
  RegDeleteValue(HKEY_CURRENT_USER, SetupKey, ValueName);
  Result := ReadRecord(ValueName, Value) = ValueMissing;
  if not Result then
    Log('Record could not be deleted: ' + ValueName);
  RegDeleteKeyIfEmpty(HKEY_CURRENT_USER, SetupKey);
  RegDeleteKeyIfEmpty(HKEY_CURRENT_USER, SetupKeyParent);
end;

// Removes only the entry that this setup recorded as its own. False if PATH or the record could not be changed:
// the record then stays, also after an uninstall, so that a later run can try again.
function RemoveOwnedPathEntry: Boolean;
var
  Entry, Ignored: String;
  State: Integer;
  CreatedPath: Boolean;
begin
  State := ReadRecord(OwnedPathValue, Entry);
  Result := State = ValueMissing;
  if State <> ValueReadable then
    Exit;
  State := ReadRecord(PathCreatedValue, Ignored);
  if State = ValueUnreadable then
    Exit;
  CreatedPath := State = ValueReadable;
  if (Entry <> '') and (UpdateUserPath(Entry, True, CreatedPath) = UpdateFailed) then
    Exit;
  Result := DeleteRecord(PathCreatedValue) and DeleteRecord(OwnedPathValue);
end;

function AddOwnedPathEntry(const Entry: String): Boolean;
var
  Owned: String;
  State, Outcome: Integer;
  CreatedPath: Boolean;
begin
  Result := False;
  // Windows would split or expand such a folder name.
  if (Pos(';', Entry) > 0) or (Pos('%', Entry) > 0) then
    Exit;
  State := ReadRecord(OwnedPathValue, Owned);
  if State = ValueUnreadable then
    Exit;
  // The record can hold one entry, so the older entry must be gone first.
  if (State = ValueReadable) and (Owned <> Entry) and not RemoveOwnedPathEntry then
    Exit;
  CreatedPath := False;
  Outcome := UpdateUserPath(Entry, False, CreatedPath);
  Result := Outcome <> UpdateFailed;
  if Outcome <> UpdateDone then
    Exit;
  if CreatedPath then
    Result := RegWriteStringValue(HKEY_CURRENT_USER, SetupKey, PathCreatedValue, '1')
  else
    Result := DeleteRecord(PathCreatedValue);
  Result := Result and RegWriteStringValue(HKEY_CURRENT_USER, SetupKey, OwnedPathValue, Entry);
  if Result then
    Exit;
  // Without the record, uninstall would leave the entry behind, so take it out again.
  if UpdateUserPath(Entry, True, CreatedPath) = UpdateFailed then
  begin
    PathLeftover := Entry;
    Log('The PATH entry was added, but it could not be recorded or taken out again: ' + Entry);
  end
  else
  begin
    DeleteRecord(PathCreatedValue);
    DeleteRecord(OwnedPathValue);
  end;
end;

// ---------- Shortcuts ----------

function ShortcutFile(const ValueName: String): String;
begin
  if ValueName = DesktopValue then
    Result := ExpandConstant('{userdesktop}\BackThought.lnk')
  else
    Result := ExpandConstant('{userprograms}\BackThought.lnk');
end;

// Deletes the file only if it still has the exact content that this setup wrote. A path alone does not prove that:
// the user can have replaced the shortcut with one of the same name. False if it could not be read or deleted.
function DeleteShortcutIfOwned(const ValueName, FileName: String): Boolean;
var
  Hash: String;
begin
  Result := True;
  if IsAbsent(FileName) or DirExists(FileName) then
    Exit;
  Result := ReadRecord(ValueName + 'SHA256', Hash) <> ValueUnreadable;
  if Result then
    try
      if GetSHA256OfFile(FileName) = Hash then
        Result := DeleteFile(FileName)
      else
        Log('Shortcut left as it is, because this setup did not create it: ' + FileName);
    except
      Result := False;
    end;
  if not Result then
    Log('Shortcut could not be read or deleted: ' + FileName);
end;

function DeleteShortcutRecord(const ValueName: String): Boolean;
begin
  Result := DeleteRecord(ValueName + 'SHA256') and DeleteRecord(ValueName);
end;

// Removes only a recorded shortcut, then its record. False, with the record kept, if that failed.
function RemoveOwnedShortcut(const ValueName: String): Boolean;
var
  FileName: String;
  State: Integer;
begin
  State := ReadRecord(ValueName, FileName);
  Result := State = ValueMissing;
  if Result then
    Exit;
  if State = ValueUnreadable then
    FileName := ShortcutFile(ValueName)
  else
  begin
    // The desktop folder can have moved, with the shortcut in it (for example into OneDrive).
    // If the recorded file is still there, one in the other place is the user's copy.
    if IsAbsent(FileName) then
      FileName := ShortcutFile(ValueName);
    Result := DeleteShortcutIfOwned(ValueName, FileName) and DeleteShortcutRecord(ValueName);
  end;
  if not Result and not IsAbsent(FileName) then
    ShortcutsNotRemoved := ShortcutsNotRemoved + #13#10 + FileName;
end;

procedure CreateOwnedShortcut(const ValueName: String);
var
  FileName: String;
  Created, Recorded: Boolean;
begin
  FileName := ShortcutFile(ValueName);
  if not RemoveOwnedShortcut(ValueName) then
    Exit;
  Created := False;
  Recorded := False;
  if not IsAbsent(FileName) then
    Log('Shortcut skipped, because this setup did not create the existing one: ' + FileName)
  else
    try
      ForceDirectories(ExtractFileDir(FileName));
      CreateShellLink(FileName, 'Open BackThought setup in your browser', ExpandConstant('{app}\bin\backthought.cmd'), 'wizard',
        ExpandConstant('{%USERPROFILE}'), ExpandConstant('{app}\bin\backthought.ico'), 0, SW_SHOWNORMAL);
      Created := True;
      Recorded := RegWriteStringValue(HKEY_CURRENT_USER, SetupKey, ValueName + 'SHA256', GetSHA256OfFile(FileName))
        and RegWriteStringValue(HKEY_CURRENT_USER, SetupKey, ValueName, FileName);
    except
      Log('Shortcut could not be created: ' + FileName + ': ' + GetExceptionMessage);
    end;
  if Recorded then
    Exit;
  // Without the record, uninstall would leave the shortcut behind, so take it out again.
  if Created and not DeleteFile(FileName) then
  begin
    ShortcutsLeftover := ShortcutsLeftover + #13#10 + FileName;
    Log('The shortcut was created, but it could not be recorded or deleted again: ' + FileName);
    Exit;
  end;
  if Created then
    DeleteShortcutRecord(ValueName);
  ShortcutsSkipped := ShortcutsSkipped + #13#10 + FileName;
end;

// ---------- Setup events ----------

function InitializeSetup: Boolean;
begin
  OldManifest := TStringList.Create;
  OldManifest.Sorted := True;
  NewManifest := TStringList.Create;
  NewManifest.Sorted := True;
  Result := True;
end;

function NextButtonClick(CurPageID: Integer): Boolean;
var
  Problem: String;
begin
  Result := True;
  // Silent runs are checked in PrepareToInstall, which sets the exit code.
  if (CurPageID = wpSelectDir) and not WizardSilent then
  begin
    Problem := CheckDestination(WizardDirValue);
    if Problem <> '' then
    begin
      SuppressibleMsgBox(Problem, mbError, MB_OK, IDOK);
      Result := False;
    end;
  end;
end;

procedure ShowScriptInstallNotice;
begin
  if ScriptNoticeShown or not FileExists(AddBackslash(ScriptInstallRoot) + 'current.json') then
    Exit;
  ScriptNoticeShown := True;
  Log('An install.ps1 installation exists. It is left as it is.');
  if not WizardSilent then
    SuppressibleMsgBox('BackThought is also installed with install.ps1 on this computer. Both can stay.' + #13#10#13#10
      + 'The shortcuts that this setup creates open this new installation. A terminal may keep running the older one until you run "install.ps1 -Uninstall".' + #13#10#13#10
      + VaultNote, mbInformation, MB_OK, IDOK);
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  AppDir, InstalledDir: String;
begin
  AppDir := RemoveBackslashUnlessRoot(ExpandConstant('{app}'));
  OldManifest.Clear;
  NewManifest.Clear;
  Result := CheckDestination(AppDir);
  if (Result = '') and FindInstalledDir(InstalledDir) then
    Result := CheckUpgrade(AppDir);
  if Result = '' then
    ShowScriptInstallNotice;
end;

function QuotedLauncher: String;
begin
  Result := '"' + ExpandConstant('{app}\bin\backthought.cmd') + '"';
end;

procedure CreateShortcuts;
var
  Problems: String;
begin
  CreateOwnedShortcut(StartMenuValue);
  if WizardIsTaskSelected('desktopicon') then
    CreateOwnedShortcut(DesktopValue)
  else
    RemoveOwnedShortcut(DesktopValue);
  Problems := '';
  if ShortcutsSkipped <> '' then
    Problems := Problems + #13#10#13#10 + 'Not created (if you already have a shortcut with this name, setup left it as it is):' + ShortcutsSkipped;
  if ShortcutsNotRemoved <> '' then
    Problems := Problems + #13#10#13#10 + 'An older BackThought shortcut that could not be removed or replaced:' + ShortcutsNotRemoved;
  if ShortcutsLeftover <> '' then
    Problems := Problems + #13#10#13#10 + 'Created, but uninstall will not remove it. Delete it yourself when you no longer need it:' + ShortcutsLeftover;
  if (Problems <> '') and not WizardSilent then
    SuppressibleMsgBox('BackThought is installed, but there was a problem with a shortcut.' + Problems + #13#10#13#10
      + 'To open BackThought without a shortcut, run:' + #13#10 + QuotedLauncher + ' wizard', mbInformation, MB_OK, IDOK);
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  PathUpdated: Boolean;
  Leftover: String;
begin
  if CurStep <> ssPostInstall then
    Exit;
  RemoveObsoleteFiles(RemoveBackslashUnlessRoot(ExpandConstant('{app}')));
  CreateShortcuts;
  if WizardIsTaskSelected('addtopath') then
    PathUpdated := AddOwnedPathEntry(ExpandConstant('{app}\bin'))
  else
    PathUpdated := RemoveOwnedPathEntry;
  if not PathUpdated then
  begin
    Log('The change to the user PATH could not be completed.');
    Leftover := '';
    if PathLeftover <> '' then
      Leftover := 'This entry was added to your user PATH, but uninstall will not remove it. Remove it yourself when you no longer need it:' + #13#10
        + PathLeftover + #13#10#13#10;
    if not WizardSilent then
      SuppressibleMsgBox('BackThought is installed, but the change to your user PATH could not be completed.' + #13#10#13#10 + Leftover
        + 'In a terminal, use the full path:' + #13#10 + QuotedLauncher, mbInformation, MB_OK, IDOK);
  end;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  Problems: String;
begin
  // Before the files go: the uninstaller can look finished to its caller before usPostUninstall runs.
  if CurUninstallStep = usUninstall then
  begin
    PathCleanupFailed := not RemoveOwnedPathEntry;
    RemoveOwnedShortcut(StartMenuValue);
    RemoveOwnedShortcut(DesktopValue);
  end
  else if CurUninstallStep = usPostUninstall then
  begin
    Problems := '';
    if PathCleanupFailed then
    begin
      Log('The cleanup of the user PATH could not be completed.');
      Problems := #13#10#13#10 + 'The cleanup of your user PATH could not be completed. If it still has a BackThought entry, edit the "Path" variable '
        + 'of your account in Windows Settings, or install BackThought again and then uninstall it.';
    end;
    if ShortcutsNotRemoved <> '' then
      Problems := Problems + #13#10#13#10 + 'This shortcut could not be removed. Delete it yourself:' + ShortcutsNotRemoved;
    if (Problems <> '') and not UninstallSilent then
      SuppressibleMsgBox('BackThought was removed, but something was left behind.' + Problems, mbInformation, MB_OK, IDOK);
  end;
end;
