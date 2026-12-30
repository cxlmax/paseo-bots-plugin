# Run in a PowerShell session with the desired proxy configuration.
[CmdletBinding()]
param(
    [string]$Conda = "conda.exe",
    [string]$Environment = "paseo-kc",
    [string]$Source = "D:\workspaces\KnowledgeCompiler",
    [string]$Vault = "D:\data\KnowledgeCompiler",
    [switch]$CheckOnly
)
$ErrorActionPreference = "Stop"
$Revision = "d79386923d6ada7de9c1deb3a5ae93e5a688bd59"

function Invoke-Checked([string]$Program, [string[]]$Arguments) {
    & $Program @Arguments
    if ($LASTEXITCODE -ne 0) {
        throw "$Program exited with $LASTEXITCODE"
    }
}

if (!(Test-Path -LiteralPath $Source)) {
    if ($CheckOnly) { throw "Knowledge Compiler source is missing" }
    Invoke-Checked git @("clone", "--depth", "1", "--branch", "v1.4.7",
        "https://github.com/GoogleCloudPlatform/knowledge-compiler.git", $Source)
}
$Head = & git -C $Source rev-parse HEAD
if ($LASTEXITCODE -ne 0 -or $Head -ne $Revision) { throw "Unexpected Knowledge Compiler revision" }
$Changes = & git -C $Source status --porcelain
if ($LASTEXITCODE -ne 0 -or $Changes) { throw "Review the local Knowledge Compiler checkout first" }
$Runner = @("run", "--no-capture-output", "-n", $Environment, "python", "-X", "utf8")

if (!$CheckOnly) {
    $Envs = & $Conda env list --json | ConvertFrom-Json
    if ($LASTEXITCODE -ne 0) { throw "Unable to list Conda environments" }
    if (!($Envs.envs | Where-Object { (Split-Path -Leaf $_) -eq $Environment })) {
        Invoke-Checked $Conda @("create", "-y", "--override-channels", "-c", "conda-forge", "-n", $Environment, "python=3.12", "pip")
    }
    Invoke-Checked $Conda ($Runner + @("-m", "pip", "install", "-e", "$Source[extract]", "-r", (Join-Path $PSScriptRoot "requirements.txt")))
    if (!(Test-Path -LiteralPath (Join-Path $Vault "index.md"))) {
        if ((Test-Path -LiteralPath $Vault) -and (Get-ChildItem -LiteralPath $Vault -Force | Select-Object -First 1)) {
            throw "Choose an empty vault directory or an existing OKF root"
        }
        Invoke-Checked $Conda ($Runner + @((Join-Path $Source "scripts/init_vault.py"), "--target", $Vault, "--json"))
    }
}
if (!(Test-Path -LiteralPath (Join-Path $Vault "index.md") -PathType Leaf)) { throw "Missing vault index" }
Invoke-Checked $Conda ($Runner + @("-m", "pip", "check"))
Invoke-Checked $Conda ($Runner + @("-m", "scripts.vault_lint", $Vault, "--strict", "--json"))
