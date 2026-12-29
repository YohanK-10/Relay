# Run from a PowerShell terminal. Stop with Ctrl+C.
$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot
$idea = 'C:\Program Files\JetBrains\IntelliJ IDEA 2026.3.2'
if (-not $env:JAVA_HOME -and (Test-Path "$idea\jbr")) { $env:JAVA_HOME="$idea\jbr" }
$maven = if (Get-Command mvn.cmd -ErrorAction SilentlyContinue) { 'mvn.cmd' } else { "$idea\plugins\maven-plugin\lib\maven3\bin\mvn.cmd" }
if (!(Test-Path 'node_modules/.bin/esbuild.cmd')) {
    npm.cmd ci --no-fund --no-audit
    if ($LASTEXITCODE) { throw 'npm ci failed' }
}
npm.cmd run build
if ($LASTEXITCODE) { throw 'Frontend build failed' }
& $maven -B -ntp test
if ($LASTEXITCODE) { throw 'Backend verification failed' }
$report = [xml](Get-Content -Raw 'target/surefire-reports/TEST-dev.relay.DocumentApiTest.xml')
$cp = $report.testsuite.properties.property | Where-Object name -eq 'java.class.path' | Select-Object -ExpandProperty value
if (!$cp) { throw 'Test classpath unavailable. Launch LocalRelay in IntelliJ.' }
Write-Host 'Starting temporary workspace. Open http://127.0.0.1:18743 when LocalRelay finishes starting.'
& "$env:JAVA_HOME\bin\java.exe" -cp "src/main/resources;$cp" dev.relay.LocalRelay
