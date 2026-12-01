# Runs the full-desktop regression level; see run.ps1.
& (Join-Path $PSScriptRoot "run.ps1") -Level full-desktop @args
exit $LASTEXITCODE
