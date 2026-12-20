$ErrorActionPreference = 'Stop'

Add-Type -Path (Join-Path $PSScriptRoot 'cursor.cs') -ReferencedAssemblies System.dll,System.Drawing.dll,System.Windows.Forms.dll
[HandNetCursor]::Run()
