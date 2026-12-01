# Runs the full-server regression level; see run.ps1.
& (Join-Path $PSScriptRoot "run.ps1") -Level full-server @args
exit $LASTEXITCODE
