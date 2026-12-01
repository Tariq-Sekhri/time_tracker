# Runs the default regression level; see run.ps1.
& (Join-Path $PSScriptRoot "run.ps1") -Level default @args
exit $LASTEXITCODE
