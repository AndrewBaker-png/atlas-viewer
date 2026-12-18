[Setup]
AppId=AtlasViewer.Desktop
AppName=Atlas Viewer
AppVersion=0.4.0
DefaultDirName={localappdata}\Programs\Atlas Viewer
DefaultGroupName=Atlas Viewer
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
OutputDir=..\target\release
OutputBaseFilename=Atlas-Viewer-0.4.0-Windows-x64
SetupIconFile=..\assets\atlas.ico
UninstallDisplayIcon={app}\Atlas Viewer.exe
Uninstallable=not IsTest
Compression=lzma2
SolidCompression=yes
WizardStyle=modern

[Files]
Source: "..\target\stage\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autoprograms}\Atlas Viewer"; Filename: "{app}\Atlas Viewer.exe"; Check: not IsTest

[Run]
Filename: "{app}\Atlas Viewer.exe"; Description: "Open Atlas Viewer"; Flags: nowait postinstall skipifsilent

[Code]
function IsTest: Boolean;
begin
  Result := ExpandConstant('{param:TEST|0}') = '1';
end;
