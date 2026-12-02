/**
 * Reads ../profile.json, the one place a user says what jobs they want.
 * Claude writes it on first run (the /job-hunt skill asks the questions);
 * profile.example.json shows every field.
 */
import * as fs from 'fs';
import * as path from 'path';
import { config } from './config';

export interface Profile {
  timezone: string;
  home_country: string;
  home_cities: string[];
  search_phrases: string[];
  linkedin: {
    remote_search_countries: string[];
    post_queries: string[];
    onsite_post_queries: string[];
    max_job_pages_per_run: number;
    max_applicants: number;
    max_company_size: number;
  };
}

export const PROFILE_FILE = path.join(config.projectRoot, 'profile.json');

export function loadProfile(): Profile {
  if (!fs.existsSync(PROFILE_FILE)) {
    throw new Error(
      `No profile.json in ${config.projectRoot}. Open the project in Claude Code and run /job-hunt ` +
        '(it asks what jobs you want and writes the file), or copy profile.example.json to profile.json and edit it.'
    );
  }
  const p = JSON.parse(fs.readFileSync(PROFILE_FILE, 'utf8'));
  const li = p.linkedin ?? {};
  return {
    timezone: p.timezone || 'UTC',
    home_country: p.home_country || '',
    home_cities: p.home_cities ?? [],
    search_phrases: p.search_phrases ?? [],
    linkedin: {
      remote_search_countries: li.remote_search_countries ?? [],
      post_queries: li.post_queries ?? [],
      onsite_post_queries: li.onsite_post_queries ?? [],
      max_job_pages_per_run: li.max_job_pages_per_run ?? 30,
      max_applicants: li.max_applicants ?? 0,
      max_company_size: li.max_company_size ?? 0,
    },
  };
}
