# QR Print Bridge Setup

The QR color-print option sends scanned text to the server queue. A Windows PC connected to the shop printer runs `tools/qr-print-agent.ps1`, claims jobs, prints them through Windows, and reports success or failure. The browser on the customer's phone never accesses the shop printer directly.

## Render setup

1. Attach a persistent disk to the `afd-hub` service and use mount path `/var/data`.
2. Set `DATA_DIR=/var/data` in the Render environment.
3. Generate a strong token on a trusted machine and set it as `QR_PRINT_BRIDGE_TOKEN` in Render. For example, run `node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('hex'))"` in PowerShell. Do not commit the generated token or send it in chat.
4. Deploy the latest commit and confirm the service is live.

The queue file is stored as `/var/data/qr-print-jobs.json` when `DATA_DIR=/var/data` is configured.

## Shop Windows PC

Install and test the printer in Windows first. `Get-Printer | Select-Object Name` lists printer names. Leave `QR_PRINT_PRINTER` unset to use the Windows default printer.

In PowerShell, set the same token that is in Render, then start the agent:

```powershell
$env:QR_PRINT_SERVER_URL = 'https://afd-hub.onrender.com'
$env:QR_PRINT_BRIDGE_TOKEN = 'paste-the-same-token-here'
$env:QR_PRINT_PRINTER = 'Your installed printer name'
.\tools\qr-print-agent.ps1
```

Keep this PowerShell window open and the PC online. A task in Windows Task Scheduler can start the script when the PC logs in. The agent makes outbound HTTPS requests; no inbound firewall port is needed.

## Customer flow

The customer scans the QR code on the site and chooses **Color print · ₹10**. A regular account is charged only when the shop bridge is online and the job is queued. Premium users are not charged. If the printer reports a failure, the server refunds the wallet charge. WhatsApp sharing remains a separate option.
