# Creates the Android signing key once: localdrop.jks and keystore.properties, both ignored by git.
param([string]$Folder = $PSScriptRoot)
$ErrorActionPreference = 'Stop'

$key = Join-Path $Folder 'localdrop.jks'
$props = Join-Path $Folder 'keystore.properties'
if ((Test-Path $key) -or (Test-Path $props)) {
    Write-Host "A key already exists in $Folder. Nothing was changed." -ForegroundColor Yellow
    exit 1
}

$keytool = @("$env:JAVA_HOME\bin\keytool.exe") + @(Get-ChildItem "$HOME\.jdks\*\bin\keytool.exe" -ErrorAction SilentlyContinue | ForEach-Object FullName) |
    Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $keytool) { $keytool = (Get-Command keytool -ErrorAction SilentlyContinue).Source }
if (-not $keytool) { Write-Host 'Java was not found. Install a JDK first.' -ForegroundColor Red; exit 1 }

function Read-Password([string]$Prompt) {
    $secure = Read-Host $Prompt -AsSecureString
    (New-Object System.Net.NetworkCredential('', $secure)).Password
}

$password = $env:LOCALDROP_STOREPASSWORD
if (-not $password) {
    Write-Host 'Choose a password for the signing key. Nothing appears while you type.'
    while ($true) {
        $password = Read-Password 'Password (8 or more letters, digits or signs, no spaces)'
        if ($password -notmatch '^[!-~]{8,}$') { Write-Host 'Too short, or it has a space or special letter. Try again.' -ForegroundColor Yellow; continue }
        if ((Read-Password 'Same password again') -cne $password) { Write-Host 'The two are different. Try again.' -ForegroundColor Yellow; continue }
        break
    }
}

$env:LD_KEY_PASSWORD = $password
$ErrorActionPreference = 'Continue'  # keytool writes normal messages to stderr
& $keytool -genkeypair -keystore $key -storetype PKCS12 -alias localdrop -keyalg RSA -keysize 4096 -validity 10000 `
    -dname 'CN=LocalDrop' '-storepass:env' LD_KEY_PASSWORD '-keypass:env' LD_KEY_PASSWORD
$failed = $LASTEXITCODE -ne 0
Remove-Item Env:LD_KEY_PASSWORD
if ($failed -or -not (Test-Path $key)) { Write-Host 'The key was not created.' -ForegroundColor Red; exit 1 }

$value = $password.Replace('\', '\\')
[IO.File]::WriteAllText($props, "storeFile=localdrop.jks`nstorePassword=$value`nkeyAlias=localdrop`nkeyPassword=$value`n")

Write-Host ''
Write-Host 'Done. Your signing key:' -ForegroundColor Green
Write-Host "  $key"
Write-Host 'Copy that file to a USB stick or another safe place, and write the password down.'
Write-Host 'Without both, you can never update the app for people who already have it.'
