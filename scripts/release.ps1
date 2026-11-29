# One-command release: bump version, push tag, publish to npm.
# Usage: powershell -ExecutionPolicy Bypass -File scripts\release.ps1 [-Bump patch|minor|major]
param(
    [ValidateSet('patch', 'minor', 'major')]
    [string]$Bump = 'patch'
)

$ErrorActionPreference = "Stop"
Set-Location (Join-Path $PSScriptRoot "..")

if (git status --porcelain) {
    throw "Working tree is dirty. Commit or stash first."
}

$name = (Get-Content package.json -Raw | ConvertFrom-Json).name
Write-Host "Releasing $name ($Bump) ..."

npm version $Bump -m "release %s"
git push
git push --tags

Write-Host "Publishing to npm (2FA prompt may appear) ..."
npm publish --access public

Write-Host "Done: $name"
