# Runs the full-mobile regression level; see run.ps1.
& (Join-Path $PSScriptRoot "run.ps1") -Level full-mobile @args
exit $LASTEXITCODE
