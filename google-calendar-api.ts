import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { google, calendar_v3 } from 'googleapis';
import dotenv from 'dotenv';

const CONFIG_DIR = path.join(__dirname, 'config');
const TOKEN_PATH = path.join(CONFIG_DIR, 'token.json');
const CREDENTIALS_PATH = path.join(CONFIG_DIR, 'credentials.json');

dotenv.config({ path: path.join(CONFIG_DIR, '.env') });

export class GoogleCalendarAPI {
    private calendar: calendar_v3.Calendar | null = null;

    /**
     * Google Calendar API requires RFC3339 timestamps (e.g. "2026-05-01T00:00:00Z").
     * Models often pass bare date strings ("2026-05-01") which cause 400 Bad Request.
     * This normalizes either format to a valid RFC3339 string.
     */
    private normalizeDateTime(dt: string, endOfDay = false): string {
        // Only normalize if it's EXACTLY a YYYY-MM-DD date.
        // If it's already a datetime (contains T or space) or looks different, leave it alone.
        if (/^\d{4}-\d{2}-\d{2}$/.test(dt)) {
            return endOfDay ? `${dt}T23:59:59Z` : `${dt}T00:00:00Z`;
        }
        return dt;
    }

    private async getClient() {
        try {
            const tokenContent = await fs.readFile(TOKEN_PATH, 'utf8');
            const tokens = JSON.parse(tokenContent);
            const oauth2Client = new google.auth.OAuth2(
                process.env.GOOGLE_CLIENT_ID,
                process.env.GOOGLE_CLIENT_SECRET,
                '' // Redirect URI not needed for token refresh
            );
            oauth2Client.setCredentials(tokens);

            // Refresh token if expired
            if (tokens.expiry_date && Date.now() > tokens.expiry_date) {
                const { credentials } = await oauth2Client.refreshAccessToken();
                if (credentials) {
                    const updatedTokens = { ...tokens, ...credentials };
                    await fs.writeFile(TOKEN_PATH, JSON.stringify(updatedTokens));
                    oauth2Client.setCredentials(updatedTokens);
                }
            }

            return oauth2Client;
        } catch (error) {
            throw new Error('Authentication token not found. Please run the auth setup script first.');
        }
    }

    private async ensureCalendar() {
        if (!this.calendar) {
            const auth = await this.getClient();
            this.calendar = google.calendar({ version: 'v3', auth });
        }
        return this.calendar;
    }

    /**
     * Lists events on the specified calendar within the time range
     * @param timeMin Start time (RFC3339 or YYYY-MM-DD)
     * @param timeMax End time (RFC3339 or YYYY-MM-DD)
     * @param calendarId Calendar to query (defaults to primary)
     * @param maxResults Maximum number of events to return
     */
    async listEvents(timeMin?: string, timeMax?: string, calendarId: string = 'primary', maxResults: number = 250) {
        const calendar = await this.ensureCalendar();
        const res = await calendar.events.list({
            calendarId: calendarId,
            timeMin: timeMin ? this.normalizeDateTime(timeMin, false) : new Date().toISOString(),
            timeMax: timeMax ? this.normalizeDateTime(timeMax, true) : undefined,
            maxResults: maxResults,
            singleEvents: true,
            orderBy: 'startTime',
        });
        return res.data.items || [];
    }

    /**
     * Creates a new event on the specified calendar
     * @param summary Title of the event
     * @param start Start time
     * @param end End time
     * @param description Optional HTML description
     * @param calendarId Target calendar
     * @param timeZone Timezone for start/end
     */
    async createEvent(summary: string, start: string, end: string, description?: string, calendarId: string = 'primary', timeZone?: string) {
        const calendar = await this.ensureCalendar();
        const localTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
        const event = {
            summary,
            description,
            start: { dateTime: start, timeZone: timeZone || localTimeZone },
            end: { dateTime: end, timeZone: timeZone || localTimeZone },
        };
        const res = await calendar.events.insert({
            calendarId: calendarId,
            requestBody: event,
        });
        return res.data;
    }

    /**
     * Updates an existing event on the specified calendar
     * @param eventId The Google Calendar event ID
     * @param calendarId Target calendar
     * @param updates Partial event data to update (summary, description, start, end)
     * @param timeZone Timezone if providing start/end updates
     */
    async updateEvent(eventId: string, calendarId: string = 'primary', updates: { summary?: string; description?: string; start?: string; end?: string }, timeZone?: string) {
        const calendar = await this.ensureCalendar();
        
        // Use patch to only update the modified fields
        const resource: any = {};
        if (updates.summary) resource.summary = updates.summary;
        if (updates.description) resource.description = updates.description;
        
        const localTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
        if (updates.start) resource.start = { dateTime: updates.start, timeZone: timeZone || localTimeZone };
        if (updates.end) resource.end = { dateTime: updates.end, timeZone: timeZone || localTimeZone };

        const res = await calendar.events.patch({
            calendarId: calendarId,
            eventId: eventId,
            requestBody: resource,
        });
        return res.data;
    }

    /**
     * Deletes an event
     * @param eventId The event ID to delete
     * @param calendarId Target calendar
     */
    async deleteEvent(eventId: string, calendarId: string = 'primary') {
        const calendar = await this.ensureCalendar();
        await calendar.events.delete({
            calendarId: calendarId,
            eventId,
        });
        return { success: true, eventId, calendarId };
    }

    /**
     * Get the next upcoming events
     */
    async getUpcomingEvents(maxResults: number = 10, calendarId: string = 'primary') {
        const calendar = await this.ensureCalendar();
        const res = await calendar.events.list({
            calendarId: calendarId,
            timeMin: new Date().toISOString(),
            maxResults: maxResults,
            singleEvents: true,
            orderBy: 'startTime',
        });
        return res.data.items || [];
    }
}

export const calendarApi = new GoogleCalendarAPI();
