# Runs the basic regression level; see run.ps1.
& (Join-Path $PSScriptRoot "run.ps1") -Level basic @args
exit $LASTEXITCODE
