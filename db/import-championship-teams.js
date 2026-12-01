// ONE-TIME SCRIPT — imports the Championship (competition code "ELC") teams
// from Football-Data.org into the existing `teams` table.
//
// Run it once, from the project root:
//     node db/import-championship-teams.js
//
// It is safe to run more than once: teams are upserted by id, so any team
// that already exists (e.g. clubs that were recently relegated from / are
// promoted to the Premier League) is simply updated, never duplicated.
//
// NOTE: this only adds TEAMS. It does not import Championship fixtures or
// competition/season rows — fetchAndSync() in import-football.js is still
// Premier League only.
//
// Place this file in the same folder as import-football.js (the `db`
// folder), since it uses the same relative paths for .env and app.db.

const Database = require('better-sqlite3');
const dotenv = require('dotenv');
const path = require('path');

dotenv.config({ path: path.join(__dirname, '../.env') });

const API_KEY = process.env.FOOTBALL_DATA_API_KEY;
const API_URL = 'https://api.football-data.org/v4/competitions/CL/teams';
const DB_PATH = path.join(__dirname, 'data', 'app.db');

if (!API_KEY) {
    console.error('Error: FOOTBALL_DATA_API_KEY is not defined in .env');
    process.exit(1);
}

async function importChampionshipTeams() {
    console.log('Fetching Championship teams from Football-Data.org...');

    // Abort if the API doesn't answer within 20 seconds, rather than hanging.
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 20000);

    let teams;
    try {
        const response = await fetch(API_URL, {
            headers: { 'X-Auth-Token': API_KEY },
            signal: controller.signal
        });

        if (!response.ok) {
            throw new Error(`HTTP error! Status: ${response.status} - ${response.statusText}`);
        }

        const data = await response.json();
        teams = data.teams;
    } finally {
        clearTimeout(timeout);
    }

    if (!Array.isArray(teams) || teams.length === 0) {
        throw new Error('The API returned no teams — nothing to import.');
    }

    console.log(`Fetched ${teams.length} teams. Writing to app.db...`);

    // Unlike the scheduled sync, this script opens its own connection and
    // closes it when finished — correct here because the process exits
    // straight afterwards (the shared-connection problem only applied to
    // code that gets called repeatedly inside a long-running server).
    const db = new Database(DB_PATH);
    db.pragma('foreign_keys = ON');

    try {
        const exists = db.prepare('SELECT 1 FROM teams WHERE id = ?');

        const upsertTeam = db.prepare(`
            INSERT INTO teams (id, name, shortname, tla, crest)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                name = excluded.name,
                shortname = excluded.shortname,
                tla = excluded.tla,
                crest = excluded.crest
        `);

        // One transaction: either every team is written or none are.
        const importAll = db.transaction((teamList) => {
            let added = 0;
            let updated = 0;

            for (const team of teamList) {
                const alreadyThere = !!exists.get(team.id);

                upsertTeam.run(
                    team.id,
                    team.name,
                    team.shortName,
                    team.tla,
                    team.crest
                );

                if (alreadyThere) {
                    updated++;
                } else {
                    added++;
                    console.log(`  + ${team.name}`);
                }
            }

            return { added, updated };
        });

        const { added, updated } = importAll(teams);

        console.log('');
        console.log(`Done! ${added} new team(s) added, ${updated} existing team(s) updated.`);
    } finally {
        db.close();
    }
}

importChampionshipTeams().catch((err) => {
    console.error('Championship team import failed:', err);
    process.exit(1);
});