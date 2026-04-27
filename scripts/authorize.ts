import fs from 'fs/promises';
import path from 'path';
import { google } from 'googleapis';
import http from 'http';
import { exec } from 'child_process';

import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const CONFIG_DIR = path.resolve(__dirname, '../config');
const CREDENTIALS_PATH = path.join(CONFIG_DIR, 'credentials.json');
const TOKEN_PATH = path.join(CONFIG_DIR, 'token.json');

// We need broader scopes for the new secretary features:
// - calendar: to list calendars and check free/busy
// - calendar.events: to manage events
const SCOPES = [
  'https://www.googleapis.com/auth/calendar',
  'https://www.googleapis.com/auth/calendar.events'
];

function openBrowser(url: string) {
  const platform = process.platform;
  let command = '';
  if (platform === 'darwin') {
    command = `open "${url}"`;
  } else if (platform === 'win32') {
    command = `start "" "${url}"`;
  } else {
    command = `xdg-open "${url}"`;
  }
  exec(command);
}

async function start() {
  console.log('📅 Pi Calendar Extension - Auth Setup');
  console.log('--------------------------------------');

  let credentialsRaw: string;
  try {
    credentialsRaw = await fs.readFile(CREDENTIALS_PATH, 'utf8');
  } catch (err) {
    console.error('❌ Error reading credentials.json!');
    console.error(`Please ensure you have placed your Google Cloud OAuth credentials file at:`);
    console.error(`  ${CREDENTIALS_PATH}`);
    console.error('See the README.md for instructions on how to create this file.');
    process.exit(1);
  }

  const credentials = JSON.parse(credentialsRaw);
  const { client_secret, client_id, redirect_uris } = credentials.installed || credentials.web;

  if (!redirect_uris || redirect_uris.length === 0) {
    console.error('❌ Error: No redirect_uris found in credentials.json.');
    console.error('Please ensure your OAuth client is configured with a redirect URI (e.g. http://localhost:3000/oauth2callback)');
    process.exit(1);
  }

  // Find a localhost redirect URI if possible
  const redirectUri = redirect_uris.find((uri: string) => uri.includes('localhost') || uri.includes('127.0.0.1')) || redirect_uris[0];
  const urlObj = new URL(redirectUri);
  const port = parseInt(urlObj.port) || (urlObj.protocol === 'https:' ? 443 : 80);

  const oAuth2Client = new google.auth.OAuth2(client_id, client_secret, redirectUri);

  const authUrl = oAuth2Client.generateAuthUrl({
    access_type: 'offline',
    scope: SCOPES,
    prompt: 'consent' // Force consent screen to ensure we get a refresh token
  });

  console.log('\n🌐 We will now open your browser to authorize access to your Google Calendar.');
  console.log('If your browser does not open automatically, please click this link:');
  console.log(`\n  ${authUrl}\n`);
  
  openBrowser(authUrl);

  const server = http.createServer(async (req, res) => {
    try {
      if (!req.url) return;
      const url = new URL(req.url, `http://localhost:${port}`);
      
      if (url.pathname === urlObj.pathname) {
        const code = url.searchParams.get('code');
        const error = url.searchParams.get('error');

        if (error) {
          res.writeHead(400, { 'Content-Type': 'text/html' });
          res.end(`<h1>Authorization Error</h1><p>${error}</p><p>You can close this window.</p>`);
          console.error(`\n❌ Authorization failed: ${error}`);
          server.close(() => process.exit(1));
          return;
        }

        if (code) {
          res.writeHead(200, { 'Content-Type': 'text/html' });
          res.end(`<h1>Authorization Successful!</h1><p>You can close this window and return to the terminal.</p>`);
          
          console.log('\n✅ Authorization successful! Fetching tokens...');
          const { tokens } = await oAuth2Client.getToken(code);
          await fs.writeFile(TOKEN_PATH, JSON.stringify(tokens, null, 2));
          console.log(`✅ Tokens saved successfully to ${TOKEN_PATH}`);
          console.log('\n🎉 Setup complete! You can now use the Calendar extension in Pi.');
          
          server.close(() => process.exit(0));
        } else {
          res.writeHead(400, { 'Content-Type': 'text/html' });
          res.end(`<h1>Invalid Request</h1><p>Missing authorization code.</p>`);
        }
      }
    } catch (err: any) {
      console.error('\n❌ Error exchanging code for tokens:', err.message);
      res.writeHead(500, { 'Content-Type': 'text/html' });
      res.end(`<h1>Error processing authorization</h1><p>${err.message}</p>`);
      server.close(() => process.exit(1));
    }
  });

  server.on('error', (err: any) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`\n❌ Error: Port ${port} is already in use.`);
      console.error(`Please ensure the redirect URI in your credentials.json uses an available port.`);
    } else {
      console.error(`\n❌ Server error: ${err.message}`);
    }
    process.exit(1);
  });

  server.listen(port, () => {
    console.log(`⏳ Waiting for authorization callback on port ${port}...`);
  });
}

start().catch(err => {
  console.error('\n❌ Unexpected error:', err);
  process.exit(1);
});
