# Runs the fast regression level; see run.ps1.
& (Join-Path $PSScriptRoot "run.ps1") -Level fast @args
exit $LASTEXITCODE
