# Runs the full regression level; see run.ps1.
& (Join-Path $PSScriptRoot "run.ps1") -Level full @args
exit $LASTEXITCODE
