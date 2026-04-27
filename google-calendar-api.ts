import fs from 'fs/promises';
import path from 'path';
import { google, calendar_v3 } from 'googleapis';
import dotenv from 'dotenv';

import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const CONFIG_DIR = path.join(__dirname, 'config');
const TOKEN_PATH = path.join(CONFIG_DIR, 'token.json');

dotenv.config({ path: path.join(CONFIG_DIR, '.env') });

export class GoogleCalendarAPI {
    private calendar: calendar_v3.Calendar | null = null;
    private authCache: any = null;


    private async getClient() {
        if (this.authCache) return this.authCache;
        try {
            const tokenContent = await fs.readFile(TOKEN_PATH, 'utf8');
            const tokens = JSON.parse(tokenContent);
            const oauth2Client = new google.auth.OAuth2(
                process.env.GOOGLE_CLIENT_ID,
                process.env.GOOGLE_CLIENT_SECRET,
                '' 
            );
            oauth2Client.setCredentials(tokens);

            if (tokens.expiry_date && Date.now() > tokens.expiry_date) {
                const { credentials } = await oauth2Client.refreshAccessToken();
                if (credentials) {
                    const updatedTokens = { ...tokens, ...credentials };
                    await fs.writeFile(TOKEN_PATH, JSON.stringify(updatedTokens));
                    oauth2Client.setCredentials(updatedTokens);
                }
            }
            this.authCache = oauth2Client;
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

    async listCalendars() {
        const calendar = await this.ensureCalendar();
        const res = await calendar.calendarList.list();
        return res.data.items || [];
    }

    async getFreeBusy(timeMin: string, timeMax: string, calendarIds: string[] = ['primary']) {
        const calendar = await this.ensureCalendar();
        const items = calendarIds.map(id => ({ id }));
        const res = await calendar.freebusy.query({
            requestBody: {
                timeMin: timeMin,
                timeMax: timeMax,
                items: items,
            }
        });
        return res.data.calendars || {};
    }

    async getEvent(eventId: string, calendarId: string = 'primary') {
        const calendar = await this.ensureCalendar();
        const res = await calendar.events.get({
            calendarId,
            eventId
        });
        return res.data;
    }

    async listEvents(timeMin?: string, timeMax?: string, calendarId: string = 'primary', maxResults: number = 250, query?: string) {
        const calendar = await this.ensureCalendar();
        const startOfToday = new Date();
        startOfToday.setHours(0, 0, 0, 0);

        const res = await calendar.events.list({
            calendarId: calendarId,
            timeMin: timeMin ? timeMin : startOfToday.toISOString(),
            timeMax: timeMax ? timeMax : undefined,
            maxResults: maxResults,
            singleEvents: true,
            orderBy: 'startTime',
            q: query
        });
        return res.data.items || [];
    }

    async createEvent(
        summary: string, 
        start: string, 
        end: string, 
        options: { 
            description?: string, 
            calendarId?: string, 
            timeZone?: string, 
            location?: string,
            attendees?: string[],
            recurrence?: string[] 
        } = {}
    ) {
        const calendar = await this.ensureCalendar();
        const localTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
        const event: calendar_v3.Schema$Event = {
            summary,
            description: options.description,
            location: options.location,
            start: { dateTime: start, timeZone: options.timeZone || localTimeZone },
            end: { dateTime: end, timeZone: options.timeZone || localTimeZone },
            recurrence: options.recurrence,
            attendees: options.attendees?.map(email => ({ email }))
        };
        const res = await calendar.events.insert({
            calendarId: options.calendarId || 'primary',
            requestBody: event,
        });
        return res.data;
    }

    async updateEvent(
        eventId: string, 
        options: {
            calendarId?: string,
            summary?: string, 
            description?: string, 
            start?: string, 
            end?: string, 
            location?: string,
            attendees?: string[],
            timeZone?: string,
            recurrence?: string[],
            recurrenceScope?: 'this' | 'all' | 'thisAndFollowing'
        } = {}
    ) {
        const calendar = await this.ensureCalendar();
        
        let targetEventId = eventId;
        if (options.recurrenceScope === 'all' && eventId.includes('_')) {
            targetEventId = eventId.split('_')[0];
        }

        const resource: calendar_v3.Schema$Event = {};
        
        if (options.summary !== undefined) resource.summary = options.summary;
        if (options.description !== undefined) resource.description = options.description;
        if (options.location !== undefined) resource.location = options.location;
        
        const localTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
        if (options.start) resource.start = { dateTime: options.start, timeZone: options.timeZone || localTimeZone };
        if (options.end) resource.end = { dateTime: options.end, timeZone: options.timeZone || localTimeZone };
        
        if (options.attendees !== undefined) {
            resource.attendees = options.attendees.map(email => ({ email }));
        }
        if (options.recurrence !== undefined) {
            resource.recurrence = options.recurrence;
        }

        const res = await calendar.events.patch({
            calendarId: options.calendarId || 'primary',
            eventId: targetEventId,
            requestBody: resource,
        });
        return res.data;
    }

    async deleteEvent(eventId: string, calendarId: string = 'primary', notifyAttendees: boolean = false, recurrenceScope?: 'this' | 'all') {
        const calendar = await this.ensureCalendar();
        let targetEventId = eventId;
        if (recurrenceScope === 'all' && eventId.includes('_')) {
            targetEventId = eventId.split('_')[0];
        }
        await calendar.events.delete({
            calendarId: calendarId,
            eventId: targetEventId,
            sendUpdates: notifyAttendees ? 'all' : 'none'
        });
        return { success: true, eventId: targetEventId, calendarId };
    }
}

export const calendarApi = new GoogleCalendarAPI();

export async function resolveTravelTime(fromLocation: string, toLocation: string): Promise<number | null> {
    try {
        const locationsContent = await fs.readFile(path.join(CONFIG_DIR, 'locations.json'), 'utf8');
        const config = JSON.parse(locationsContent);
        
        const sortedKeys = Object.keys(config.places).sort((a, b) => b.length - a.length);
        
        const fromKey = sortedKeys.find(k => fromLocation.toLowerCase().includes(k.toLowerCase()) || config.places[k].label.toLowerCase() === fromLocation.toLowerCase());
        const toKey = sortedKeys.find(k => toLocation.toLowerCase().includes(k.toLowerCase()) || config.places[k].label.toLowerCase() === toLocation.toLowerCase());
        
        if (fromKey && toKey) {
            const routeKey1 = `${fromKey}→${toKey}`;
            const routeKey2 = `${toKey}→${fromKey}`;
            const travelTime = config.travel_times[routeKey1] || config.travel_times[routeKey2];
            
            if (travelTime) {
                const mode = config.default_mode as keyof typeof travelTime;
                return travelTime[mode] || travelTime.drive || travelTime.walk || null;
            }
        }
        return null;
    } catch (e) {
        return null;
    }
}
