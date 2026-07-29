<#
  Rebuilds ShepherdReader.exe from native/*.cs using the in-box .NET Framework C#
  compiler (no .NET SDK required). Requires the WebView2 SDK DLLs to already be in the
  app root (Microsoft.Web.WebView2.Core.dll, .WinForms.dll, WebView2Loader.dll).

  Every referenced assembly ships with Windows: System.IO.Compression gives us
  ZIP/CBZ/EPUB, System.Xml.Linq parses the EPUB OPF. Nothing comes from NuGet.
#>
$ErrorActionPreference = 'Stop'
$App = Split-Path -Parent $PSScriptRoot
$csc = "$env:SystemRoot\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
if (-not (Test-Path $csc)) { throw "csc.exe not found at $csc" }
if (-not (Test-Path "$App\app.ico")) { & "$App\bin\make-icon.ps1" | Out-Null }

$sources = @(
  "$App\native\Json.cs",
  "$App\native\Library.cs",
  "$App\native\Archive.cs",
  "$App\native\Server.cs",
  "$App\native\Program.cs"
)
foreach ($s in $sources) { if (-not (Test-Path $s)) { throw "missing source: $s" } }

$cscArgs = @(
  '/nologo', '/target:winexe', '/platform:x64', '/optimize+',
  "/out:$App\ShepherdReader.exe",
  "/win32icon:$App\app.ico",
  "/reference:$App\Microsoft.Web.WebView2.Core.dll",
  "/reference:$App\Microsoft.Web.WebView2.WinForms.dll",
  '/reference:System.dll',
  '/reference:System.Core.dll',
  '/reference:System.Drawing.dll',
  '/reference:System.Windows.Forms.dll',
  '/reference:System.IO.Compression.dll',
  '/reference:System.IO.Compression.FileSystem.dll',
  '/reference:System.Xml.dll',
  '/reference:System.Xml.Linq.dll'
) + $sources

& $csc $cscArgs
if ($LASTEXITCODE -eq 0 -and (Test-Path "$App\ShepherdReader.exe")) {
  Write-Output ("Built ShepherdReader.exe ({0} KB)" -f [math]::Round((Get-Item "$App\ShepherdReader.exe").Length / 1KB))
} else {
  throw "Build failed (exit $LASTEXITCODE)"
}
