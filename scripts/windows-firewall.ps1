#Requires -Version 5.1
<#
  Allow the Remote Localhost dashboard and tunnel through Windows Firewall.

  Usage (PowerShell):
    .\scripts\windows-firewall.ps1 -Status                 # diagnose, no changes, no admin needed
    .\scripts\windows-firewall.ps1                         # rules for Private/Domain networks
    .\scripts\windows-firewall.ps1 -IncludePublic           # also allow the local subnet on Public Wi-Fi
    .\scripts\windows-firewall.ps1 -SetPrivate              # instead, mark this Wi-Fi as Private
    .\scripts\windows-firewall.ps1 -HttpPort 8787 -TunnelPort 8788 -IncludePublic
    .\scripts\windows-firewall.ps1 -IncludePublic -PublicRemoteAddress 10.0.0.23

  Windows classifies most home Wi-Fi as Public, and rules scoped to Private/Domain
  do nothing there. -IncludePublic opens the ports to the local subnet only
  (RemoteAddress LocalSubnet), which is what a phone on the same router needs.
  -SetPrivate changes the network category instead; both fixes work, pick one.
#>
[CmdletBinding()]
param(
  [int]$HttpPort = 8787,
  [int]$TunnelPort = 8788,
  [switch]$IncludePublic,
  [switch]$SetPrivate,
  [switch]$Status,
  [string]$PublicRemoteAddress = 'LocalSubnet'
)

$ErrorActionPreference = 'Stop'

function Test-Admin {
  $principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
  $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Get-ActiveProfileCategories {
  @(Get-NetConnectionProfile -ErrorAction SilentlyContinue |
      Select-Object -ExpandProperty NetworkCategory -Unique)
}

function Show-Report {
  Write-Host ''
  Write-Host 'Networks'
  if (Get-NetConnectionProfile -ErrorAction SilentlyContinue) {
    Get-NetConnectionProfile |
      Select-Object Name, InterfaceAlias, NetworkCategory, IPv4Connectivity |
      Format-Table -AutoSize | Out-Host
  } else {
    Write-Host '  (no active connection profiles)'
  }

  Write-Host 'Firewall rules for Remote Localhost'
  $rules = @(Get-NetFirewallRule -DisplayName 'Remote Localhost*' -ErrorAction SilentlyContinue)
  if ($rules.Count -eq 0) {
    Write-Host '  (none)'
    return
  }
  foreach ($rule in $rules) {
    $ports = @($rule | Get-NetFirewallPortFilter | Select-Object -ExpandProperty LocalPort)
    $remote = @($rule | Get-NetFirewallAddressFilter | Select-Object -ExpandProperty RemoteAddress)
    Write-Host ("  {0,-44} tcp {1,-11} {2,-26} from {3}" -f `
        $rule.DisplayName, ($ports -join ','), $rule.Profile, ($remote -join ','))
  }
}

function Test-Covered {
  param([string]$Category, [int]$Port)
  $rules = @(Get-NetFirewallRule -DisplayName 'Remote Localhost*' -ErrorAction SilentlyContinue |
      Where-Object { $_.Enabled -eq 'True' -and $_.Direction -eq 'Inbound' -and $_.Action -eq 'Allow' })
  foreach ($rule in $rules) {
    $cats = @($rule.Profile -split ',\s*')
    if ($cats -notcontains $Category -and $cats -notcontains 'Any') { continue }
    $ports = @($rule | Get-NetFirewallPortFilter | Select-Object -ExpandProperty LocalPort)
    if ($ports -contains "$Port" -or $ports -contains 'Any') { return $rule }
  }
  return $null
}

$categories = Get-ActiveProfileCategories
$publicActive = $categories -contains 'Public'

if ($Status) {
  Show-Report
  Write-Host ''
  Write-Host 'Port coverage on the active network(s)'
  $blocked = $false
  foreach ($category in $categories) {
    foreach ($port in @($HttpPort, $TunnelPort)) {
      $rule = Test-Covered -Category $category -Port $port
      if ($rule) {
        Write-Host ("  {0,-8} tcp {1,-6} allowed by '{2}'" -f $category, $port, $rule.DisplayName) -ForegroundColor Green
      } else {
        $blocked = $true
        Write-Host ("  {0,-8} tcp {1,-6} BLOCKED - no rule for this profile" -f $category, $port) -ForegroundColor Yellow
      }
    }
  }
  if ($blocked) {
    Write-Host ''
    Write-Host 'Fix: -IncludePublic (local subnet only) or -SetPrivate.' -ForegroundColor Yellow
  }
  exit 0
}

if (-not (Test-Admin)) {
  throw 'Run this from an elevated PowerShell window (right-click Start > Terminal (Admin)) or pass -Status for a read-only report.'
}

if ($SetPrivate) {
  $public = @(Get-NetConnectionProfile -ErrorAction SilentlyContinue |
      Where-Object { $_.NetworkCategory -eq 'Public' })
  foreach ($profile in $public) {
    Set-NetConnectionProfile -InterfaceAlias $profile.InterfaceAlias -NetworkCategory Private
    Write-Host "Set network '$($profile.Name)' ($($profile.InterfaceAlias)) to Private"
  }
  $categories = Get-ActiveProfileCategories
  $publicActive = $categories -contains 'Public'
}

$existing = @(Get-NetFirewallRule -DisplayName 'Remote Localhost*' -ErrorAction SilentlyContinue)
if ($existing.Count -gt 0) {
  Remove-NetFirewallRule -DisplayName 'Remote Localhost*'
}

$targets = @(
  @{ Name = 'Remote Localhost (dashboard)'; Port = $HttpPort },
  @{ Name = 'Remote Localhost (tunnel)'; Port = $TunnelPort }
)

foreach ($target in $targets) {
  New-NetFirewallRule `
    -DisplayName $target.Name `
    -Direction Inbound `
    -Action Allow `
    -Protocol TCP `
    -LocalPort $target.Port `
    -Profile Domain, Private `
    -RemoteAddress Any | Out-Null
  Write-Host "Allowed TCP $($target.Port)  ($($target.Name))  profiles: Domain, Private"
}

if ($IncludePublic -or $publicActive) {
  foreach ($target in $targets) {
    $name = "$($target.Name), local subnet"
    New-NetFirewallRule `
      -DisplayName $name `
      -Direction Inbound `
      -Action Allow `
      -Protocol TCP `
      -LocalPort $target.Port `
      -Profile Public `
      -RemoteAddress $PublicRemoteAddress | Out-Null
    Write-Host "Allowed TCP $($target.Port)  ($name)  profile: Public, from $PublicRemoteAddress"
  }
}

Show-Report

if ($publicActive) {
  Write-Host ''
  if ($IncludePublic -or $SetPrivate) {
    Write-Host 'Public Wi-Fi: this subnet can reach the dashboard and tunnel, other networks cannot.' -ForegroundColor Green
  } else {
    Write-Warning 'This network is Public, so the Private rules above do not cover it: the phone will fail to connect.'
    Write-Warning 'Re-run with -IncludePublic (local subnet only) or with -SetPrivate.'
  }
  Write-Host 'If the phone still cannot connect, the router is probably isolating wireless clients.' -ForegroundColor Yellow
}
