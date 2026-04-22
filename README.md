# 📅 Pi Calendar Extension

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)

A robust Google Calendar integration for the  [Pi Coding Agent](https://pi.dev) that enables listing, creating, identifying, deleting, and tracking upcoming calendar events using natural language.

---

## Features

- **Multi-Calendar Support**: Interact with your primary calendar and any other shared or secondary calendars simultaneously.
- **Natural Language Event Management**: "Schedule a sync tomorrow at 3pm", "Delete the dentist appointment from Friday", "What are my upcoming meetings?"
- **TUI Dashboard**: Visualize your upcoming events directly in your terminal using `/calendar`.
- **Timezone Aware**: Leverages robust RFC3339 date normalization, ensuring AI agents rarely hallucinate the correct scheduling span.

## Quick Install

Use the `pi` package manager to install this extension directly from GitHub:

```bash
pi install git:github.com/<your-username>/pi-calendar-extension
```

To just try it out temporarily:
```bash
pi -e git:github.com/<your-username>/pi-calendar-extension
```

## Setup Guide

To use the Google Calendar API, you must provide your own OAuth credentials.

### 1. Generate Google Cloud Credentials
1. Go to the [Google Cloud Console](https://console.cloud.google.com/).
2. Create a new project (e.g., "Pi Agent Integrations").
3. Navigate to **APIs & Services > Library** and enable the **Google Calendar API**.
4. Navigate to **APIs & Services > OAuth consent screen** and configure it as "External" (or "Internal" if you have Google Workspace). Add your email as a test user.
5. Navigate to **APIs & Services > Credentials**. Click **Create Credentials > OAuth client ID**.
6. Select **Web application** as the application type.
7. Under **Authorized redirect URIs**, add `http://localhost:3000/oauth2callback`.
8. Download the JSON file and save it as `config/credentials.json` within this extension's directory. 
   *(If you installed via `pi install`, find the directory in your `~/.pi/agent/git/github.com/...` path or your local project).*

### 2. Run the Setup Script
Navigate to the directory where this extension is located and run the setup script:

```bash
npm run setup
```
This will open your browser, prompt you to authorize your Google Account, and save the session `token.json` automatically.

### 3. (Optional) Configure Multiple Calendars
By default, the extension uses your primary calendar. If you want to use multiple calendars, copy the `config/.env.example` file to `config/.env` and update the `CALENDAR_IDS` string:

```env
CALENDAR_IDS=Primary:primary,Work:work@group.calendar.google.com
```

## Usage

This extension adds the `calendar` tool, allowing Pi to interact with your schedule.

**Example Prompts:**
- *"What's on my schedule today?"*
- *"Create a 1 hour focus block on the Work calendar tomorrow at 2 PM."*
- *"Delete all upcoming 'Status Sync' meetings from my calendar."*

### Interactive Command
Type `/calendar` in your Pi session to bring up a TUI interface showing upcoming events for all configured calendars.

## Security & Privacy
This extension completely executes locally. The `token.json` and `credentials.json` holding your Google API refresh tokens never leave your machine.
Please make sure the `config/` directory is never committed back to GitHub!

See the [SECURITY.md](SECURITY.md) guidelines for more information.

## Contributing
Bug reports and pull requests are welcome on GitHub. This project is intended to be a safe, welcoming space for collaboration. Please see [CONTRIBUTING.md](CONTRIBUTING.md) for details.

## License
The extension is available as open source under the terms of the [MIT License](LICENSE).
