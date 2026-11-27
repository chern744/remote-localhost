#Requires -RunAsAdministrator
<#
  Allow the Remote Localhost dashboard and tunnel through Windows Firewall.

  Usage (PowerShell as Administrator):
    powershell -ExecutionPolicy Bypass -File .\scripts\windows-firewall.ps1
    powershell -ExecutionPolicy Bypass -File .\scripts\windows-firewall.ps1 -HttpPort 8787 -TunnelPort 8788

  By default the rules only apply to Private and Domain networks. Add
  -IncludePublic if Windows classifies your Wi-Fi as Public (less safe).
#>
param(
  [int]$HttpPort = 8787,
  [int]$TunnelPort = 8788,
  [switch]$IncludePublic
)

$ErrorActionPreference = 'Stop'

$profiles = @('Private', 'Domain')
if ($IncludePublic) { $profiles += 'Public' }

$rules = @(
  @{ Name = 'Remote Localhost (dashboard)'; Port = $HttpPort },
  @{ Name = 'Remote Localhost (tunnel)'; Port = $TunnelPort }
)

foreach ($rule in $rules) {
  $existing = Get-NetFirewallRule -DisplayName $rule.Name -ErrorAction SilentlyContinue
  if ($existing) {
    Remove-NetFirewallRule -DisplayName $rule.Name
  }
  New-NetFirewallRule `
    -DisplayName $rule.Name `
    -Direction Inbound `
    -Action Allow `
    -Protocol TCP `
    -LocalPort $rule.Port `
    -Profile $profiles | Out-Null
  Write-Host "Allowed TCP $($rule.Port)  ($($rule.Name))"
}

Write-Host ""
Write-Host "Profiles: $($profiles -join ', ')"
Write-Host "If the phone still cannot connect, check that this Wi-Fi network is"
Write-Host "set to Private and that the router does not isolate wireless clients."
