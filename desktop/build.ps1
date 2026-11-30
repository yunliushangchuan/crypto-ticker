$ErrorActionPreference = 'Stop'

$sdkVersion = '1.0.4314.35'
$sdkCache = Join-Path ([System.IO.Path]::GetTempPath()) "crypto-ticker-webview2-$sdkVersion"
$sdk = Join-Path $sdkCache 'sdk'
$managed = Join-Path $sdk 'lib/net462'
$loader = Join-Path $sdk 'build/native/x64/WebView2Loader.dll'
$compiler = Join-Path $env:WINDIR 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
$web = Join-Path (Split-Path -Parent $PSScriptRoot) 'dist'
$out = Join-Path $PSScriptRoot 'out'
$exe = Join-Path $out '币价速览.exe'

if (!(Test-Path -LiteralPath $loader) -or !(Test-Path -LiteralPath "$managed/Microsoft.Web.WebView2.WinForms.dll")) {
    New-Item -ItemType Directory -Force -Path $sdkCache | Out-Null
    $package = Join-Path $sdkCache 'webview2.zip'
    $packageUri = "https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/$sdkVersion/microsoft.web.webview2.$sdkVersion.nupkg"
    Invoke-WebRequest -Uri $packageUri -OutFile $package
    Expand-Archive -LiteralPath $package -DestinationPath $sdk -Force
}

New-Item -ItemType Directory -Force -Path $out | Out-Null
$page = Get-Content -LiteralPath (Join-Path $web 'index.html') -Raw -Encoding UTF8
$pin = @'
<button class="pin" id="pin" type="button" aria-pressed="false">
  <svg viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M8 3h4l-.5 5 2.5 3v1H6v-1l2.5-3L8 3Zm2 9v5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>
  置顶
</button>
'@
$head = @'
  <link rel="stylesheet" href="./desktop.css">
  <link rel="stylesheet" href="./advisor.css">
  <script src="./ai.js" defer></script>
  <script src="./desktop.js" defer></script>
  <script src="./chart.js" defer></script>
  <script src="./advisor.js" defer></script>
</head>
'@
$page = $page.Replace('</head>', $head).Replace('</footer>', "$pin</footer>")
$chart = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'chart.html') -Raw -Encoding UTF8
$page = $page.Replace('  <template id="quote-template">', "$chart  <template id=`"quote-template`">")
$embeddedPage = [System.IO.Path]::GetTempFileName()
try {
    [System.IO.File]::WriteAllText($embeddedPage, $page, [System.Text.UTF8Encoding]::new($false))
    $compilerArgs = @(
        '/nologo', '/target:winexe', '/platform:x64', '/optimize+', '/codepage:65001'
        "/win32manifest:$PSScriptRoot/widget.manifest"
        "/win32icon:$PSScriptRoot/app.ico"
        "/out:$exe"
        '/reference:System.Windows.Forms.dll', '/reference:System.Drawing.dll'
        '/reference:System.Web.Extensions.dll'
        "/reference:$managed/Microsoft.Web.WebView2.Core.dll"
        "/reference:$managed/Microsoft.Web.WebView2.WinForms.dll"
        "/resource:$managed/Microsoft.Web.WebView2.Core.dll,Microsoft.Web.WebView2.Core.dll"
        "/resource:$managed/Microsoft.Web.WebView2.WinForms.dll,Microsoft.Web.WebView2.WinForms.dll"
        "/resource:$loader,WebView2Loader.dll"
        "/resource:$sdk/LICENSE.txt,WebView2.LICENSE.txt", "/resource:$sdk/NOTICE.txt,WebView2.NOTICE.txt"
        "/resource:$embeddedPage,index.html", "/resource:$web/style.css,style.css", "/resource:$web/ticker.js,ticker.js"
        "/resource:$web/app-icon.png,app-icon.png"
        "/resource:$PSScriptRoot/desktop.css,desktop.css", "/resource:$PSScriptRoot/desktop.js,desktop.js"
        "/resource:$PSScriptRoot/ai.js,ai.js", "/resource:$PSScriptRoot/advisor.js,advisor.js"
        "/resource:$PSScriptRoot/advisor.css,advisor.css"
        "/resource:$PSScriptRoot/chart.js,chart.js"
        (Join-Path $PSScriptRoot 'Widget.cs')
        (Join-Path $PSScriptRoot 'CodexBridge.cs')
    )
    & $compiler @compilerArgs
    if ($LASTEXITCODE) { throw "编译失败，退出代码 $LASTEXITCODE" }
    Get-Item -LiteralPath $exe | Select-Object FullName, Length
} finally {
    Remove-Item -LiteralPath $embeddedPage
}
