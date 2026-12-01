// Load environment variables FIRST, before anything below reads process.env
require('dotenv').config();

const express = require('express');
const path = require('path');
const session = require('express-session');
const bcrypt = require('bcrypt');
const crypto = require('crypto');
const db = require('./db/init');
const cron = require('node-cron');
const { fetchAndSync } = require('./db/import-football');
const { calculateScores } = require('./db/calcscores');


const app = express();
const PORT = 3000;

const ALLOW_LEAGUE_CREATION = process.env.ALLOW_LEAGUE_CREATION !== 'false';

app.use(express.json());

app.use(session({
  secret: process.env.SESSION_SECRET,
  resave: false,
  saveUninitialized: false
}));

// ─────────────────────────────────────────────
// GATEKEEPER for PAGES — redirects to /signin if not logged in.
// ─────────────────────────────────────────────
function requireLogin(req, res, next) {
  if (!req.session.userId) {
    return res.redirect('/signin');
  }
  next();
}

// ─────────────────────────────────────────────
// GATEKEEPER for API ROUTES — sends a JSON error instead of redirecting.
// ─────────────────────────────────────────────
function requireLoginApi(req, res, next) {
  if (!req.session.userId) {
    return res.status(401).json({ error: 'Not logged in' });
  }
  next();
}

// ─────────────────────────────────────────────
// GATEKEEPER for "must belong to a league" — runs AFTER requireLogin.
// If the session already has a currentleague picked, nothing more to
// check. Otherwise, look up whether this user is a member of ANY
// league at all. If so, silently pick the first one as the default.
// If they belong to NO leagues whatsoever, they're forced onto the
// join-league page — nothing else in the app is reachable until then.
// ─────────────────────────────────────────────
function requireLeague(req, res, next) {
  if (req.session.currentleague) {
    return next();
  }

  const anyLeague = db.prepare(`
    SELECT leaguesid FROM leagueuser WHERE userid = ? ORDER BY leaguesid LIMIT 1
  `).get(req.session.userId);

  if (anyLeague) {
    req.session.currentleague = anyLeague.leaguesid;
    return next();
  }

  return res.redirect('/app/join-league.html');
}

// ─────────────────────────────────────────────
// Shared join-code generator — used by create-league. Keeps retrying
// until it lands on a code not already in use.
// ─────────────────────────────────────────────
function generateUniqueJoinCode() {
  const exists = db.prepare('SELECT 1 FROM leagues WHERE joinID = ?');
  let code;
  do {
    code = crypto.randomBytes(4).toString('hex').toUpperCase();
  } while (exists.get(code));
  return code;
}

app.get('/', (req, res) => {
  res.redirect('/signin');
});

// ---------------------------------------------------------------------------
// AUTH ROUTES
// ---------------------------------------------------------------------------

app.post('/api/signup', async (req, res) => {
  const { username, email, password } = req.body;

  if (!username || !email || !password) {
    return res.status(400).json({ error: 'Missing fields' });
  }

  try {
    const hashed = await bcrypt.hash(password, 10);

    const insert = db.prepare(
      'INSERT INTO users (username, name, email, passwordhashed, userroleid) VALUES (?, ?, ?, ?, 1)'
    );
    insert.run(username, username, email, hashed);

    // Not auto-logging in after signup — user goes back to /signin.
    res.json({ success: true });

  } catch (err) {
    if (err.message.includes('UNIQUE')) {
      if (err.message.includes('username')) {
        return res.status(409).json({ error: 'Username already taken' });
      }
      return res.status(409).json({ error: 'Email already registered' });
    }
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/signin', async (req, res) => {
  const { email, password } = req.body;

  // Look the user up by EMAIL now, not username. Username still exists
  // in the users table (used for display everywhere — leaderboards,
  // the All Scores grid, etc.) but it's no longer how someone logs in.
  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
  if (!user) {
    // Same deliberately vague error as before — doesn't reveal whether
    // the email exists, standard practice to avoid leaking account info.
    return res.status(401).json({ error: 'Invalid email or password' });
  }

  const match = await bcrypt.compare(password, user.passwordhashed);
  if (!match) {
    return res.status(401).json({ error: 'Invalid email or password' });
  }

  req.session.userId = user.id;
  res.json({ success: true });
});

app.post('/api/signout', (req, res) => {
  req.session.destroy(() => res.json({ success: true }));
});

const { Resend } = require('resend');
const resend = new Resend(process.env.RESEND_API_KEY);

// POST /api/forgot-password — generates a one-time token, emails a reset
// link. Always responds with the SAME generic message whether or not the
// email exists, so this endpoint can't be used to check who has an account.
app.post('/api/forgot-password', async (req, res) => {
  const { email } = req.body;

  if (!email) {
    return res.status(400).json({ error: 'Email required' });
  }

  const user = db.prepare('SELECT id FROM users WHERE email = ?').get(email);

  if (user) {
    // The raw token goes in the emailed link — the DATABASE only ever
    // stores a hash of it, same principle as passwordhashed. If the
    // database leaked, the stored hashes alone can't be used to reset
    // anyone's password.
    const rawToken = crypto.randomBytes(32).toString('hex');
    const hashedToken = crypto.createHash('sha256').update(rawToken).digest('hex');

    // Token expires in 1 hour — stored as a plain millisecond timestamp,
    // simplest thing to compare against Date.now() later.
    const expiry = Date.now() + 60 * 60 * 1000;

    db.prepare(`
      UPDATE users SET resettoken = ?, resettokenexpiry = ? WHERE id = ?
    `).run(hashedToken, String(expiry), user.id);

    const resetLink = `https://www.awpredictions.uk/reset-password.html?token=${rawToken}`;

    try {
      await resend.emails.send({
        from: 'AWPredictApp <admin@awpredictions.uk>',
        to: email,
        subject: 'Reset your password',
        html: `
          <p>Someone requested a password reset for your AWPredictApp account.</p>
          <p><a href="${resetLink}">Click here to reset your password</a></p>
          <p>This link expires in 1 hour. If you didn't request this, you can ignore this email.</p>
        `
      });
    } catch (err) {
      // Log it, but still respond with the generic success message below —
      // we don't want a Resend outage to reveal whether the email exists.
      console.error('Failed to send reset email:', err);
    }
  }

  // Same response regardless of whether user was found above.
  res.json({ message: 'If that email is registered, a reset link has been sent.' });
});

// POST /api/reset-password — verifies the token (hash + expiry match),
// then sets a new password and clears the token so it can't be reused.
app.post('/api/reset-password', async (req, res) => {
  const { token, newPassword } = req.body;

  if (!token || !newPassword) {
    return res.status(400).json({ error: 'Missing fields' });
  }

  const hashedToken = crypto.createHash('sha256').update(token).digest('hex');

  const user = db.prepare(`
    SELECT id, resettokenexpiry FROM users WHERE resettoken = ?
  `).get(hashedToken);

  if (!user) {
    return res.status(400).json({ error: 'Invalid or expired reset link' });
  }

  if (Date.now() > Number(user.resettokenexpiry)) {
    return res.status(400).json({ error: 'Invalid or expired reset link' });
  }

  const newHashed = await bcrypt.hash(newPassword, 10);

  // Clearing resettoken/resettokenexpiry means this exact link can never
  // be used a second time, even within its 1-hour window.
  db.prepare(`
    UPDATE users SET passwordhashed = ?, resettoken = NULL, resettokenexpiry = NULL
    WHERE id = ?
  `).run(newHashed, user.id);

  res.json({ success: true });
});

// ---------------------------------------------------------------------------
// USER SETTINGS API — change username or password. Two separate routes
// since they're independent actions with different validation needs
// (uniqueness check vs. current-password verification).
// ---------------------------------------------------------------------------

app.post('/api/change-username', requireLoginApi, (req, res) => {
  const userId = req.session.userId;
  const { newUsername } = req.body;

  if (!newUsername) {
    return res.status(400).json({ error: 'Username required' });
  }

  try {
    db.prepare('UPDATE users SET username = ? WHERE id = ?').run(newUsername, userId);
    res.json({ success: true });
  } catch (err) {
    // Same UNIQUE-constraint pattern used in /api/signup — username
    // has a UNIQUE index, so a duplicate throws rather than silently
    // overwriting someone else's username.
    if (err.message.includes('UNIQUE')) {
      return res.status(409).json({ error: 'Username already taken' });
    }
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/change-password', async (req, res) => {
  if (!req.session.userId) {
    return res.status(401).json({ error: 'Not logged in' });
  }

  const userId = req.session.userId;
  const { currentPassword, newPassword } = req.body;

  if (!currentPassword || !newPassword) {
    return res.status(400).json({ error: 'Missing fields' });
  }

  // Must verify the CURRENT password before allowing a change —
  // otherwise anyone with a hijacked/logged-in session (e.g. someone
  // who walked up to an unlocked browser) could silently lock the
  // real owner out by setting a new password with no proof they know
  // the old one.
  const user = db.prepare('SELECT passwordhashed FROM users WHERE id = ?').get(userId);
  const match = await bcrypt.compare(currentPassword, user.passwordhashed);

  if (!match) {
    return res.status(401).json({ error: 'Current password is incorrect' });
  }

  const newHashed = await bcrypt.hash(newPassword, 10);
  db.prepare('UPDATE users SET passwordhashed = ? WHERE id = ?').run(newHashed, userId);

  res.json({ success: true });
});

// GET /api/teams — every team, for the favourite-team picker dropdown.
app.get('/api/teams', requireLoginApi, (req, res) => {
  const teams = db.prepare(`
    SELECT id, name, shortname, crest FROM teams ORDER BY name
  `).all();

  res.json({ teams });
});

// GET /api/favourite-team — the logged-in user's current pick (or null).
app.get('/api/favourite-team', requireLoginApi, (req, res) => {
  const row = db.prepare('SELECT favouriteteamid FROM users WHERE id = ?')
    .get(req.session.userId);

  res.json({ teamId: row ? row.favouriteteamid : null });
});

// POST /api/favourite-team — saves a pick; sending null clears it.
app.post('/api/favourite-team', requireLoginApi, (req, res) => {
  const { teamId } = req.body;

  // Verify the team really exists, so a tampered request can't store
  // an ID that points at nothing.
  if (teamId !== null && teamId !== undefined) {
    const exists = db.prepare('SELECT 1 FROM teams WHERE id = ?').get(teamId);
    if (!exists) {
      return res.status(400).json({ error: 'Unknown team' });
    }
  }

  try {
    db.prepare('UPDATE users SET favouriteteamid = ? WHERE id = ?')
      .run(teamId ?? null, req.session.userId);
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

// ---------------------------------------------------------------------------
// LEAGUES API — powers the header dropdown, and reports whether the
// logged-in user OWNS each league (used to hide "League Settings" for
// members who aren't owners).
// ---------------------------------------------------------------------------

app.get('/api/leagues', requireLoginApi, (req, res) => {
  const userId = req.session.userId;

  const userLeagues = db.prepare(`
    SELECT
      leagues.id,
      leagues.name,
      leagueuser.owner
    FROM leagues
    JOIN leagueuser ON leagues.id = leagueuser.leaguesid
    WHERE leagueuser.userid = ?
    ORDER BY leagues.id
  `).all(userId);

  if (userLeagues.length === 0) {
    return res.json({ leagues: userLeagues });
  }

  if (!req.session.currentleague) {
    req.session.currentleague = userLeagues[0].id;
  }

  res.json({ leagues: userLeagues, currentleague: req.session.currentleague });
});

// POST /api/join-league — looks up a league by its join code, adds the
// current user as a (non-owner) member if not already one, and makes
// it their currentleague for this session.
app.post('/api/join-league', requireLoginApi, (req, res) => {
  const userId = req.session.userId;
  const { joinCode } = req.body;

  if (!joinCode) {
    return res.status(400).json({ error: 'Join code required' });
  }

  const league = db.prepare('SELECT id FROM leagues WHERE joinID = ?').get(joinCode);

  if (!league) {
    return res.status(404).json({ error: 'Invalid join code' });
  }

  const alreadyMember = db.prepare(`
    SELECT id FROM leagueuser WHERE userid = ? AND leaguesid = ?
  `).get(userId, league.id);

  if (!alreadyMember) {
    db.prepare(`
      INSERT INTO leagueuser (leaguesid, userid, owner) VALUES (?, ?, 'no')
    `).run(league.id, userId);
  }

  req.session.currentleague = league.id;
  res.json({ success: true });
});

// ---------------------------------------------------------------------------
// COMPETITIONS / SEASONS API — powers the dropdowns on the create-league
// form. Only returns competitions/seasons that actually have games
// loaded against them, so the user can't pick something with no fixtures.
// ---------------------------------------------------------------------------

app.get('/api/competitions', requireLoginApi, (req, res) => {
  const competitions = db.prepare(`
    SELECT DISTINCT competitions.id, competitions.name, competitions.code, competitions.emblem
    FROM competitions
    JOIN games ON games.competitionid = competitions.id
    ORDER BY competitions.name
  `).all();

  res.json({ competitions });
});

app.get('/api/competitions/:competitionId/seasons', requireLoginApi, (req, res) => {
  const seasons = db.prepare(`
    SELECT DISTINCT seasons.id, seasons.startdate, seasons.enddate, seasons.winner
    FROM seasons
    JOIN games ON games.seasonid = seasons.id
    WHERE games.competitionid = ?
    ORDER BY seasons.startdate DESC
  `).all(req.params.competitionId);

  res.json({ seasons });
});

// POST /api/create-league — mirrors /api/join-league's shape: creates the
// league row, adds the creator as owner in leagueuser, and sets it as
// currentleague for this session so the next page load lands them in it.
app.post('/api/create-league', requireLoginApi, (req, res) => {
  if (!ALLOW_LEAGUE_CREATION) {
    return res.status(403).json({ error: 'League creation is currently disabled' });
  }
  const userId = req.session.userId;
  const { name, competitionId, seasonId } = req.body;

  if (!name || !competitionId || !seasonId) {
    return res.status(400).json({ error: 'Name, competition and season are required' });
  }

  // Confirm this competition/season pairing actually has games, same
  // check the dropdown endpoints rely on — protects against a tampered
  // request sending a mismatched pair.
  const validPair = db.prepare(`
    SELECT 1 FROM games WHERE competitionid = ? AND seasonid = ? LIMIT 1
  `).get(competitionId, seasonId);

  if (!validPair) {
    return res.status(400).json({ error: 'That season does not belong to that competition' });
  }

  const joinID = generateUniqueJoinCode();

  const insertLeague = db.prepare(`
    INSERT INTO leagues (
      name, joinID, seasonid, competitionid,
      wildcardonoff, winscore, perfectscore, losescore,
      wildcardwinscore, wildcardlosescore, updatedatetime
    ) VALUES (?, ?, ?, ?, 0, 1, 3, 0, 1, 0, CURRENT_TIMESTAMP)
  `);

  const insertOwner = db.prepare(`
    INSERT INTO leagueuser (leaguesid, userid, owner) VALUES (?, ?, 'yes')
  `);

  const createLeague = db.transaction(() => {
    const result = insertLeague.run(name, joinID, seasonId, competitionId);
    insertOwner.run(result.lastInsertRowid, userId);
    return result.lastInsertRowid;
  });

  try {
    const leagueId = createLeague();
    req.session.currentleague = leagueId;
    res.json({ success: true, leagueId, joinID });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

// ---------------------------------------------------------------------------
// APP CONFIG API — lets the frontend know which features are currently
// switched on, without needing a page reload to change.
// ---------------------------------------------------------------------------

app.get('/api/app-config', (req, res) => {
  res.json({ allowLeagueCreation: ALLOW_LEAGUE_CREATION });
});

// ---------------------------------------------------------------------------
// SCORES API — powers the "Your Scores" page
// ---------------------------------------------------------------------------

app.get('/api/scores', requireLoginApi, (req, res) => {
  const userId = req.session.userId;
  const currentleague = req.session.currentleague;

  if (!currentleague) {
    return res.status(400).json({ error: 'No league selected' });
  }

  const league = db.prepare('SELECT wildcardonoff FROM leagues WHERE id = ?').get(currentleague);

  const range = db.prepare('SELECT MIN(matchday) AS min, MAX(matchday) AS max FROM games').get();

  if (range.min === null) {
    return res.json({ gameweek: null, minGameweek: null, maxGameweek: null, wildcardEnabled: false, games: [] });
  }

  let gameweek;

  if (req.query.gameweek) {
    gameweek = Number(req.query.gameweek);
  } else {
    const nextUnplayed = db.prepare(`
      SELECT MIN(matchday) AS gw FROM games WHERE status != 'FINISHED'
    `).get();
    gameweek = nextUnplayed.gw ?? range.min;
  }

  const games = db.prepare(`
    SELECT
      games.id,
      games.utcdate AS date,
      games.status,
      hometeam.name AS hometeamname,
      hometeam.crest AS hometeamcrest,
      awayteam.name AS awayteamname,
      awayteam.crest AS awayteamcrest
    FROM games
    JOIN teams AS hometeam ON games.hometeamid = hometeam.id
    JOIN teams AS awayteam ON games.awayteamid = awayteam.id
    WHERE games.matchday = ?
    ORDER BY games.utcdate
  `).all(gameweek);

  const existingScore = db.prepare(`
    SELECT hometeamscore, awayteamscore, wildcardused FROM playersscore
    WHERE userid = ? AND gameid = ? AND leagueid = ?
  `);

  const gamesWithPredictions = games.map((game) => {
    const existing = existingScore.get(userId, game.id, currentleague);
    return {
      ...game,
      predictedHomeScore: existing ? existing.hometeamscore : null,
      predictedAwayScore: existing ? existing.awayteamscore : null,
      wildcardUsed: existing ? existing.wildcardused === 'yes' : false
    };
  });

  res.json({
    gameweek,
    minGameweek: range.min,
    maxGameweek: range.max,
    wildcardEnabled: !!league.wildcardonoff,
    games: gamesWithPredictions
  });
});

app.post('/api/scores', requireLoginApi, (req, res) => {
  const userId = req.session.userId;
  const currentleague = req.session.currentleague;
  const { predictions } = req.body;

  if (!currentleague) {
    return res.status(400).json({ error: 'No league selected' });
  }

  if (!Array.isArray(predictions) || predictions.length === 0) {
    return res.status(400).json({ error: 'No predictions provided' });
  }

  const getGame = db.prepare('SELECT status, matchday, utcdate FROM games WHERE id = ?');
  const findExisting = db.prepare(`
    SELECT id FROM playersscore WHERE userid = ? AND gameid = ? AND leagueid = ?
  `);
  const updateScore = db.prepare(`
    UPDATE playersscore
    SET hometeamscore = ?, awayteamscore = ?, wildcardused = ?, updatedatetime = CURRENT_TIMESTAMP
    WHERE id = ?
  `);
  const insertScore = db.prepare(`
    INSERT INTO playersscore (userid, leagueid, gameid, hometeamscore, awayteamscore, wildcardused, updatedatetime)
    VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
  `);

  // Same rule as the frontend: locked once FINISHED, or once we're
  // within one hour of kickoff — whichever comes first. This is the
  // check that actually matters; the client-side version is just UX.
  function isGameLocked(game) {
    if (game.status === 'FINISHED') return true;

    const kickoff = new Date(game.utcdate);
    const oneHourBeforeKickoff = kickoff.getTime() - 60 * 60 * 1000;
    return Date.now() >= oneHourBeforeKickoff;
  }

  const countOtherWildcardsInMatchday = db.prepare(`
    SELECT COUNT(*) AS count
    FROM playersscore
    JOIN games ON games.id = playersscore.gameid
    WHERE playersscore.userid = ?
      AND playersscore.leagueid = ?
      AND games.matchday = ?
      AND playersscore.wildcardused = 'yes'
      AND playersscore.gameid != ?
  `);

  const saveAll = db.transaction((predictionList) => {
    const wildcardCountByMatchday = {};

    for (const p of predictionList) {
      if (!p.wildcardUsed) continue;

      const game = getGame.get(p.gameId);
      if (!game) {
        throw new Error(`Game ${p.gameId} does not exist`);
      }

      wildcardCountByMatchday[game.matchday] = (wildcardCountByMatchday[game.matchday] || 0) + 1;

      const otherCount = countOtherWildcardsInMatchday.get(userId, currentleague, game.matchday, p.gameId).count;
      if (otherCount > 0) {
        throw new Error(`Only one wildcard can be used per gameweek (Gameweek ${game.matchday})`);
      }
    }

    for (const matchday in wildcardCountByMatchday) {
      if (wildcardCountByMatchday[matchday] > 1) {
        throw new Error(`Only one wildcard can be used per gameweek (Gameweek ${matchday})`);
      }
    }

    for (const p of predictionList) {
      const game = getGame.get(p.gameId);

      if (!game) {
        throw new Error(`Game ${p.gameId} does not exist`);
      }
      if (isGameLocked(game)) {
        throw new Error(`Game ${p.gameId} is no longer editable`);
      }

      const wildcardValue = p.wildcardUsed ? 'yes' : 'no';
      const existing = findExisting.get(userId, p.gameId, currentleague);

      if (existing) {
        updateScore.run(p.hometeamscore, p.awayteamscore, wildcardValue, existing.id);
      } else {
        insertScore.run(userId, currentleague, p.gameId, p.hometeamscore, p.awayteamscore, wildcardValue);
      }
    }
  });

  try {
    saveAll(predictions);
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(400).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// ALL SCORES API — powers the "All Scores" grid page. Returns EVERY game
// across every gameweek (no gameweek filtering anymore), every member of
// the current league, and a flat list of predictions including the
// points (leaguescore) each one earned.
// ---------------------------------------------------------------------------

app.get('/api/all-scores', requireLoginApi, (req, res) => {
  const currentleague = req.session.currentleague;

  if (!currentleague) {
    return res.status(400).json({ error: 'No league selected' });
  }

  // Every game, across every gameweek — ordered so the frontend can
  // group consecutive rows into "Gameweek 1", "Gameweek 2", etc.
  // sections just by watching for when gameweek (matchday) changes as
  // it loops.
  const games = db.prepare(`
    SELECT
        games.id,
        games.utcdate AS date,
        games.matchday AS gameweek,
        games.status,
        games.scorefulltimehome AS hometeamscore,
        games.scorefulltimeaway AS awayteamscore,
        hometeam.name AS hometeamname,
        hometeam.crest AS hometeamcrest,
        awayteam.name AS awayteamname,
        awayteam.crest AS awayteamcrest
    FROM games
    JOIN teams AS hometeam ON games.hometeamid = hometeam.id
    JOIN teams AS awayteam ON games.awayteamid = awayteam.id
    ORDER BY games.matchday, games.utcdate
  `).all();

  // Every member of the current league — becomes the column list.
  const users = db.prepare(`
    SELECT users.id, users.username
    FROM leagueuser
    JOIN users ON users.id = leagueuser.userid
    WHERE leagueuser.leaguesid = ?
    ORDER BY users.username
  `).all(currentleague);

  // Every prediction in this league, across every game — no gameid
  // filtering needed now, since we want the full picture regardless
  // of gameweek. Includes leaguescore, which is what shows the points
  // earned per prediction (NULL until the score calculation has run
  // for that game).
  const predictions = db.prepare(`
    SELECT userid, gameid, hometeamscore, awayteamscore, wildcardused, leaguescore
    FROM playersscore
    WHERE leagueid = ?
  `).all(currentleague);

  res.json({ games, users, predictions });
});

// ---------------------------------------------------------------------------
// DASHBOARD API — league leaderboard: total points, prediction accuracy,
// perfect/correct/wrong counts, ranked. No gameweek breakdown — this is
// a single aggregate across the whole season so far.
// ---------------------------------------------------------------------------

app.get('/api/dashboard', requireLoginApi, (req, res) => {
  const currentleague = req.session.currentleague;

  if (!currentleague) {
    return res.status(400).json({ error: 'No league selected' });
  }

  const leaderboard = db.prepare(`
    SELECT
      users.id,
      users.username,
      teams.crest AS teamcrest,
      teams.name AS teamname,

      COALESCE(SUM(playersscore.leaguescore), 0) AS totalpoints,

      COUNT(CASE
        WHEN playersscore.hometeamscore IS NOT NULL
         AND playersscore.awayteamscore IS NOT NULL
        THEN 1
      END) AS predictionsmade,

      COUNT(CASE
        WHEN games.scorefulltimehome IS NOT NULL
         AND games.scorefulltimeaway IS NOT NULL
         AND playersscore.hometeamscore IS NOT NULL
         AND playersscore.awayteamscore IS NOT NULL
        THEN 1
      END) AS gamesplayedpredicted,

      COUNT(CASE
        WHEN games.scorefulltimehome = playersscore.hometeamscore
         AND games.scorefulltimeaway = playersscore.awayteamscore
        THEN 1
      END) AS perfectcount,

      COUNT(CASE
        WHEN games.scorefulltimehome IS NOT NULL
         AND playersscore.hometeamscore IS NOT NULL
         AND (playersscore.wildcardused IS NULL OR playersscore.wildcardused != 'yes')
         AND NOT (
             games.scorefulltimehome = playersscore.hometeamscore
             AND games.scorefulltimeaway = playersscore.awayteamscore
         )
         AND (
             (playersscore.hometeamscore > playersscore.awayteamscore AND games.scorefulltimehome > games.scorefulltimeaway)
             OR (playersscore.hometeamscore < playersscore.awayteamscore AND games.scorefulltimehome < games.scorefulltimeaway)
             OR (playersscore.hometeamscore = playersscore.awayteamscore AND games.scorefulltimehome = games.scorefulltimeaway)
         )
        THEN 1
      END) AS correctcount,

      COUNT(CASE
        WHEN playersscore.wildcardused = 'yes'
         AND playersscore.hometeamscore IS NOT NULL
         AND playersscore.awayteamscore IS NOT NULL
        THEN 1
      END) AS wildcardsused,

      COUNT(CASE
        WHEN playersscore.wildcardused = 'yes'
         AND games.scorefulltimehome = playersscore.hometeamscore
         AND games.scorefulltimeaway = playersscore.awayteamscore
        THEN 1
      END) AS wildcardscorrect

    FROM leagueuser
    JOIN users ON users.id = leagueuser.userid
    LEFT JOIN teams ON teams.id = users.favouriteteamid
    LEFT JOIN playersscore
      ON playersscore.userid = users.id
     AND playersscore.leagueid = leagueuser.leaguesid
    LEFT JOIN games ON games.id = playersscore.gameid
    WHERE leagueuser.leaguesid = ?
    GROUP BY users.id, users.username, teams.crest, teams.name
    ORDER BY totalpoints DESC, users.username ASC
  `).all(currentleague);

  res.json({ leaderboard });
});

// ---------------------------------------------------------------------------
// STATISTICS API — powers the "Statistics" page. Personal performance stats
// for the logged-in user, within their current league. Everything is worked
// out here in JS from one query of the user's predictions (a few hundred
// rows at most), which is much easier to read and check than doing it all
// in SQL.
//
// Definitions (kept consistent with the Dashboard):
//   perfect = exact scoreline (a winning wildcard counts as perfect)
//   correct = right result but wrong scoreline, NON-wildcard only
//   wrong   = everything else (a lost wildcard counts as wrong)
//
// Best / worst week only consider gameweeks that are COMPLETE (every game
// finished, ignoring postponed/cancelled) and where the user had at least
// one scored prediction — otherwise a half-played week would always look
// like the "worst" week.
// ---------------------------------------------------------------------------

app.get('/api/statistics', requireLoginApi, (req, res) => {
  const userId = req.session.userId;
  const currentleague = req.session.currentleague;

  if (!currentleague) {
    return res.status(400).json({ error: 'No league selected' });
  }

  try {
    const rows = db.prepare(`
      SELECT
        playersscore.hometeamscore AS predhome,
        playersscore.awayteamscore AS predaway,
        playersscore.wildcardused,
        COALESCE(playersscore.leaguescore, 0) AS points,
        games.matchday,
        games.scorefulltimehome AS acthome,
        games.scorefulltimeaway AS actaway,
        games.hometeamid,
        games.awayteamid,
        hometeam.name AS hometeamname,
        hometeam.crest AS hometeamcrest,
        awayteam.name AS awayteamname,
        awayteam.crest AS awayteamcrest
      FROM playersscore
      JOIN games ON games.id = playersscore.gameid
      JOIN teams AS hometeam ON hometeam.id = games.hometeamid
      JOIN teams AS awayteam ON awayteam.id = games.awayteamid
      WHERE playersscore.userid = ?
        AND playersscore.leagueid = ?
        AND playersscore.hometeamscore IS NOT NULL
        AND playersscore.awayteamscore IS NOT NULL
      ORDER BY games.utcdate, games.id
    `).all(userId, currentleague);

    // Gameweeks that still have games waiting to be played.
    const incompleteWeeks = new Set(
      db.prepare(`
        SELECT matchday FROM games
        GROUP BY matchday
        HAVING SUM(CASE WHEN status NOT IN ('FINISHED', 'POSTPONED', 'CANCELLED') THEN 1 ELSE 0 END) > 0
      `).all().map((r) => r.matchday)
    );

    const round1 = (n) => Math.round(n * 10) / 10;

    function classify(r) {
      const exact = r.predhome === r.acthome && r.predaway === r.actaway;
      if (exact) return 'perfect';
      if (r.wildcardused === 'yes') return 'wrong';
      const predicted = Math.sign(r.predhome - r.predaway);
      const actual = Math.sign(r.acthome - r.actaway);
      return predicted === actual ? 'correct' : 'wrong';
    }

    const weeksMap = new Map();
    const teamsMap = new Map();
    const scorelineCounts = {};
    const totals = { perfect: 0, correct: 0, wrong: 0, points: 0 };
    const wildcards = { used: 0, played: 0, won: 0, points: 0 };

    let playedCount = 0;
    let predictedGoalsTotal = 0;
    let actualGoalsTotal = 0;
    let currentStreak = 0;
    let bestStreak = 0;

    function getWeek(matchday) {
      if (!weeksMap.has(matchday)) {
        weeksMap.set(matchday, {
          gameweek: matchday,
          points: 0,
          predictions: 0,
          scored: 0,
          perfect: 0,
          correct: 0,
          wrong: 0,
          complete: !incompleteWeeks.has(matchday)
        });
      }
      return weeksMap.get(matchday);
    }

    function getTeam(id, name, crest) {
      if (!teamsMap.has(id)) {
        teamsMap.set(id, { id, name, crest, games: 0, points: 0, perfect: 0, correct: 0, wrong: 0 });
      }
      return teamsMap.get(id);
    }

    for (const r of rows) {
      const week = getWeek(r.matchday);
      week.predictions++;

      const scoreline = `${r.predhome}-${r.predaway}`;
      scorelineCounts[scoreline] = (scorelineCounts[scoreline] || 0) + 1;

      if (r.wildcardused === 'yes') wildcards.used++;

      const played = r.acthome !== null && r.actaway !== null;
      if (!played) continue;

      playedCount++;
      const outcome = classify(r);

      week.scored++;
      week[outcome]++;
      week.points += r.points;

      totals[outcome]++;
      totals.points += r.points;

      predictedGoalsTotal += r.predhome + r.predaway;
      actualGoalsTotal += r.acthome + r.actaway;

      if (r.wildcardused === 'yes') {
        wildcards.played++;
        wildcards.points += r.points;
        if (outcome === 'perfect') wildcards.won++;
      }

      // Both teams in the game get credit/blame for this prediction.
      const home = getTeam(r.hometeamid, r.hometeamname, r.hometeamcrest);
      const away = getTeam(r.awayteamid, r.awayteamname, r.awayteamcrest);
      for (const team of [home, away]) {
        team.games++;
        team.points += r.points;
        team[outcome]++;
      }

      // Streak of "hits" (perfect or correct), in kickoff order.
      if (outcome === 'wrong') {
        currentStreak = 0;
      } else {
        currentStreak++;
        if (currentStreak > bestStreak) bestStreak = currentStreak;
      }
    }

    // --- League rank (same ordering as the Dashboard) ---
    const standings = db.prepare(`
      SELECT users.id, COALESCE(SUM(playersscore.leaguescore), 0) AS total
      FROM leagueuser
      JOIN users ON users.id = leagueuser.userid
      LEFT JOIN playersscore
        ON playersscore.userid = users.id
       AND playersscore.leagueid = leagueuser.leaguesid
      WHERE leagueuser.leaguesid = ?
      GROUP BY users.id, users.username
      ORDER BY total DESC, users.username ASC
    `).all(currentleague);

    const rankIndex = standings.findIndex((s) => s.id === userId);

    // --- Weeks ---
    const weeks = [...weeksMap.values()].sort((a, b) => a.gameweek - b.gameweek);
    const eligibleWeeks = weeks.filter((w) => w.complete && w.scored > 0);

    let bestWeek = null;
    let worstWeek = null;
    for (const w of eligibleWeeks) {
      if (!bestWeek || w.points > bestWeek.points) bestWeek = w;
      if (!worstWeek || w.points < worstWeek.points) worstWeek = w;
    }

    const avgPointsPerWeek = eligibleWeeks.length > 0
      ? round1(eligibleWeeks.reduce((sum, w) => sum + w.points, 0) / eligibleWeeks.length)
      : null;

    // --- Teams ---
    const teams = [...teamsMap.values()].map((t) => ({
      ...t,
      hitRate: t.games > 0 ? (t.perfect + t.correct) / t.games : 0
    }));

    teams.sort((a, b) =>
      b.points - a.points
      || (b.perfect + b.correct) - (a.perfect + a.correct)
      || a.name.localeCompare(b.name)
    );

    const bestTeam = teams.length > 0 ? teams[0] : null;

    // "Toughest to predict" = lowest hit rate. Needs a few games to mean
    // anything, so prefer teams with at least 3 scored predictions and only
    // fall back to everyone if nobody has that many yet.
    const toughCandidates = teams.filter((t) => t.games >= 3);
    const toughPool = toughCandidates.length > 0 ? toughCandidates : teams;
    const toughestTeam = toughPool.length > 0
      ? [...toughPool].sort((a, b) =>
          a.hitRate - b.hitRate || b.games - a.games || a.name.localeCompare(b.name)
        )[0]
      : null;

    // --- Favourite scoreline ---
    let favouriteScoreline = null;
    for (const [score, count] of Object.entries(scorelineCounts)) {
      if (!favouriteScoreline || count > favouriteScoreline.count) {
        favouriteScoreline = { score, count };
      }
    }

    const favRow = db.prepare('SELECT favouriteteamid FROM users WHERE id = ?').get(userId);
    const favouriteTeamId = favRow ? favRow.favouriteteamid : null;

    res.json({
      hasData: playedCount > 0,
      summary: {
        totalPoints: totals.points,
        rank: rankIndex >= 0 ? rankIndex + 1 : null,
        members: standings.length,
        predictionsMade: rows.length,
        gamesScored: playedCount,
        pendingPredictions: rows.length - playedCount,
        avgPointsPerWeek
      },
      accuracy: {
        perfect: totals.perfect,
        correct: totals.correct,
        wrong: totals.wrong,
        perfectPct: playedCount > 0 ? Math.round((totals.perfect / playedCount) * 100) : null,
        outcomePct: playedCount > 0 ? Math.round(((totals.perfect + totals.correct) / playedCount) * 100) : null
      },
      weeks,
      bestWeek,
      worstWeek,
      eligibleWeekCount: eligibleWeeks.length,
      teams,
      bestTeam,
      toughestTeam,
      streaks: { current: currentStreak, best: bestStreak },
      wildcards,
      favouriteTeamId,
      habits: {
        favouriteScoreline,
        avgPredictedGoals: playedCount > 0 ? round1(predictedGoalsTotal / playedCount) : null,
        avgActualGoals: playedCount > 0 ? round1(actualGoalsTotal / playedCount) : null
      }
    });

  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

// ---------------------------------------------------------------------------
// TEAM COMPARISON API — powers the "Team Comparison" section of the
// Statistics page. For ONE team, returns that team's most recent finished
// games alongside what the logged-in user predicted for each, so they can
// see how far off they were.
//
//   GET /api/statistics/team/:teamId?limit=5   (limit is clamped to 1–20)
//
// Games the user didn't predict are still returned (hasPick: false) so the
// list really is the team's last N games; the averages in `summary` only
// use games the user DID predict. Signed differences are "predicted minus
// actual", so a positive number means the user predicted too many goals.
// ---------------------------------------------------------------------------

app.get('/api/statistics/team/:teamId', requireLoginApi, (req, res) => {
  const userId = req.session.userId;
  const currentleague = req.session.currentleague;

  if (!currentleague) {
    return res.status(400).json({ error: 'No league selected' });
  }

  const teamId = Number(req.params.teamId);
  if (!Number.isInteger(teamId)) {
    return res.status(400).json({ error: 'Invalid team' });
  }

  let limit = parseInt(req.query.limit, 10);
  if (!Number.isInteger(limit)) limit = 5;
  limit = Math.min(Math.max(limit, 1), 20);

  try {
    const team = db.prepare('SELECT id, name, crest FROM teams WHERE id = ?').get(teamId);
    if (!team) {
      return res.status(404).json({ error: 'Team not found' });
    }

    const rows = db.prepare(`
      SELECT
        games.matchday,
        games.utcdate,
        games.hometeamid,
        games.scorefulltimehome AS acthome,
        games.scorefulltimeaway AS actaway,
        hometeam.name AS hometeamname,
        hometeam.crest AS hometeamcrest,
        awayteam.name AS awayteamname,
        awayteam.crest AS awayteamcrest,
        playersscore.hometeamscore AS predhome,
        playersscore.awayteamscore AS predaway,
        playersscore.wildcardused,
        playersscore.leaguescore
      FROM games
      JOIN teams AS hometeam ON hometeam.id = games.hometeamid
      JOIN teams AS awayteam ON awayteam.id = games.awayteamid
      LEFT JOIN playersscore
        ON playersscore.gameid = games.id
       AND playersscore.userid = ?
       AND playersscore.leagueid = ?
      WHERE (games.hometeamid = ? OR games.awayteamid = ?)
        AND games.scorefulltimehome IS NOT NULL
        AND games.scorefulltimeaway IS NOT NULL
      ORDER BY games.utcdate DESC, games.id DESC
      LIMIT ?
    `).all(userId, currentleague, teamId, teamId, limit);

    const round1 = (n) => Math.round(n * 10) / 10;

    // Same definitions as the rest of the Statistics page:
    // perfect = exact score; correct = right result, non-wildcard only.
    function classify(r) {
      if (r.predhome === r.acthome && r.predaway === r.actaway) return 'perfect';
      if (r.wildcardused === 'yes') return 'wrong';
      const predicted = Math.sign(r.predhome - r.predaway);
      const actual = Math.sign(r.acthome - r.actaway);
      return predicted === actual ? 'correct' : 'wrong';
    }

    const tally = { predicted: 0, perfect: 0, correct: 0, wrong: 0, goalsOff: 0, predFor: 0, actFor: 0, predAgainst: 0, actAgainst: 0 };

    const games = rows.map((r) => {
      const teamIsHome = r.hometeamid === teamId;
      const hasPick = r.predhome !== null && r.predaway !== null;

      const game = {
        gameweek: r.matchday,
        date: r.utcdate,
        teamIsHome,
        hometeamname: r.hometeamname,
        hometeamcrest: r.hometeamcrest,
        awayteamname: r.awayteamname,
        awayteamcrest: r.awayteamcrest,
        acthome: r.acthome,
        actaway: r.actaway,
        hasPick,
        predhome: hasPick ? r.predhome : null,
        predaway: hasPick ? r.predaway : null,
        wildcard: hasPick && r.wildcardused === 'yes',
        points: hasPick ? (r.leaguescore ?? 0) : null,
        outcome: null,
        goalsOff: null,
        homeDiff: null,
        awayDiff: null
      };

      if (hasPick) {
        game.outcome = classify(r);
        game.homeDiff = r.predhome - r.acthome;
        game.awayDiff = r.predaway - r.actaway;
        game.goalsOff = Math.abs(game.homeDiff) + Math.abs(game.awayDiff);

        tally.predicted++;
        tally[game.outcome]++;
        tally.goalsOff += game.goalsOff;
        tally.predFor += teamIsHome ? r.predhome : r.predaway;
        tally.actFor += teamIsHome ? r.acthome : r.actaway;
        tally.predAgainst += teamIsHome ? r.predaway : r.predhome;
        tally.actAgainst += teamIsHome ? r.actaway : r.acthome;
      }

      return game;
    });

    const n = tally.predicted;

    res.json({
      team,
      limit,
      games,
      summary: {
        predictedGames: n,
        perfect: tally.perfect,
        correct: tally.correct,
        wrong: tally.wrong,
        avgGoalsOff: n > 0 ? round1(tally.goalsOff / n) : null,
        avgPredictedFor: n > 0 ? round1(tally.predFor / n) : null,
        avgActualFor: n > 0 ? round1(tally.actFor / n) : null,
        avgPredictedAgainst: n > 0 ? round1(tally.predAgainst / n) : null,
        avgActualAgainst: n > 0 ? round1(tally.actAgainst / n) : null
      }
    });

  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});


// ---------------------------------------------------------------------------
// LEAGUE SETTINGS API — powers the "League Settings" page.
// Only the league's OWNER (leagueuser.owner = 'yes') can view or edit.
// ---------------------------------------------------------------------------

app.get('/api/leaguesettings', requireLoginApi, (req, res) => {
  const userId = req.session.userId;
  const currentleague = req.session.currentleague;

  if (!currentleague) {
    return res.status(400).json({ error: 'No league selected' });
  }

  const league = db.prepare(`
    SELECT
      leagues.name,
      leagues.joinID AS joinid,
      leagues.wildcardonoff,
      leagues.winscore,
      leagues.perfectscore,
      leagues.losescore,
      leagues.wildcardwinscore,
      leagues.wildcardlosescore,
      leagues.hidetime,
      competitions.name AS competitionname,
      seasons.startdate AS seasonstartdate,
      seasons.enddate AS seasonenddate
    FROM leagues
    JOIN leagueuser ON leagues.id = leagueuser.leaguesid
    JOIN competitions ON competitions.id = leagues.competitionid
    JOIN seasons ON seasons.id = leagues.seasonid
    WHERE leagueuser.userid = ?
      AND leagueuser.leaguesid = ?
      AND leagueuser.owner = 'yes'
  `).get(userId, currentleague);

  if (!league) {
    return res.status(403).json({ error: 'Not authorized to view this league' });
  }

  res.json({ league });
});

app.post('/api/leaguesettings', requireLoginApi, (req, res) => {
  const userId = req.session.userId;
  const currentleague = req.session.currentleague;

  const {
    name,
    wildcardonoff,
    winscore,
    perfectscore,
    losescore,
    wildcardwinscore,
    wildcardlosescore,
    hidetime
  } = req.body;

  if (!currentleague) {
    return res.status(400).json({ error: 'No league selected' });
  }

  const owns = db.prepare(`
    SELECT 1 FROM leagueuser WHERE userid = ? AND leaguesid = ? AND owner = 'yes'
  `).get(userId, currentleague);

  if (!owns) {
    return res.status(403).json({ error: 'Not authorized to edit this league' });
  }

  const update = db.prepare(`
    UPDATE leagues
    SET name = ?,
        wildcardonoff = ?,
        winscore = ?,
        perfectscore = ?,
        losescore = ?,
        wildcardwinscore = ?,
        wildcardlosescore = ?,
        hidetime = ?,
        updatedatetime = CURRENT_TIMESTAMP
    WHERE id = ?
  `);

  try {
    update.run(
      name,
      wildcardonoff ? 1 : 0,
      winscore,
      perfectscore,
      losescore,
      wildcardwinscore,
      wildcardlosescore,
      hidetime,
      currentleague
    );
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

// ---------------------------------------------------------------------------
// RECALCULATE LEAGUE SCORES — recalculates every player's leaguescore
// whenever the league's own settings have changed more recently than the
// scores were last touched.
//
// NOTE: the scoring rules below MUST match calcscores.js:
//   - Not-yet-played games stay NULL (picked up later by calculateScores)
//   - Wildcard is all-or-nothing: EXACT scoreline wins, anything else loses
//   - Normal: exact = perfectscore, correct outcome = winscore, else losescore
// ---------------------------------------------------------------------------

app.post('/api/recalculate-league-scores', requireLoginApi, (req, res) => {
  const currentleague = req.session.currentleague;

  if (!currentleague) {
    return res.status(400).json({ error: 'No league selected' });
  }

  const leagueLastUpdate = db.prepare(`
    SELECT MAX(updatedatetime) AS lastupdatedatetime FROM leagues WHERE id = ?
  `).get(currentleague);

  const scoresLastUpdate = db.prepare(`
    SELECT MAX(updatedatetime) AS lastupdatedatetime FROM playersscore WHERE leagueid = ?
  `).get(currentleague);

  const leagueUpdatedAt = leagueLastUpdate.lastupdatedatetime
    ? new Date(leagueLastUpdate.lastupdatedatetime.replace(' ', 'T'))
    : null;
  const scoresUpdatedAt = scoresLastUpdate.lastupdatedatetime
    ? new Date(scoresLastUpdate.lastupdatedatetime.replace(' ', 'T'))
    : null;

  const needsRecalculation = !scoresUpdatedAt || (leagueUpdatedAt && leagueUpdatedAt > scoresUpdatedAt);

  if (!needsRecalculation) {
    return res.json({ recalculated: false });
  }

  const recalculate = db.prepare(`
    UPDATE playersscore
    SET leaguescore = (
        SELECT
            CASE
                WHEN playersscore.hometeamscore IS NULL OR playersscore.awayteamscore IS NULL THEN 0

                -- Game not played yet: leave NULL so calculateScores() scores it later
                WHEN games.scorefulltimehome IS NULL OR games.scorefulltimeaway IS NULL THEN NULL

                -- Wildcard is all-or-nothing: exact scoreline only
                WHEN playersscore.wildcardused = 'yes' THEN
                    CASE
                        WHEN playersscore.hometeamscore = games.scorefulltimehome
                             AND playersscore.awayteamscore = games.scorefulltimeaway
                        THEN leagues.wildcardwinscore
                        ELSE leagues.wildcardlosescore
                    END

                ELSE
                    CASE
                        WHEN playersscore.hometeamscore = games.scorefulltimehome
                             AND playersscore.awayteamscore = games.scorefulltimeaway
                        THEN leagues.perfectscore
                        WHEN (
                            (playersscore.hometeamscore > playersscore.awayteamscore AND games.scorefulltimehome > games.scorefulltimeaway)
                            OR (playersscore.hometeamscore < playersscore.awayteamscore AND games.scorefulltimehome < games.scorefulltimeaway)
                            OR (playersscore.hometeamscore = playersscore.awayteamscore AND games.scorefulltimehome = games.scorefulltimeaway)
                        )
                        THEN leagues.winscore
                        ELSE leagues.losescore
                    END
            END
        FROM games, leagues
        WHERE games.id = playersscore.gameid AND leagues.id = playersscore.leagueid
    )
    WHERE leagueid = ?
  `);

  try {
    const result = recalculate.run(currentleague);
    res.json({ recalculated: true, rowsUpdated: result.changes });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

// ---------------------------------------------------------------------------
// PROTECTED PAGES
// ---------------------------------------------------------------------------

// join-league.html gets ONLY requireLogin — deliberately skips
// requireLeague, since this is the one page someone with zero leagues
// must still be able to reach. Registered BEFORE the generic /app/:page
// route below, so Express matches this exact path first.
app.get('/app/join-league.html', requireLogin, (req, res) => {
  res.sendFile(path.join(__dirname, 'protected', 'join-league.html'), (err) => {
    if (err) res.status(404).send('Page not found');
  });
});

// Every other protected page requires BOTH a valid login AND at least
// one league — requireLeague redirects to join-league.html if neither
// the session nor the database has a league for this user yet.
app.get('/app/:page', requireLogin, requireLeague, (req, res) => {
  const requested = path.basename(req.params.page);
  const filePath = path.join(__dirname, 'protected', requested);
  res.sendFile(filePath, (err) => {
    if (err) res.status(404).send('Page not found');
  });
});

app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));

// ---------------------------------------------------------------------------
// START SERVER + INITIAL SYNC
// (single app.listen — there used to be two, which tries to bind the same
// port twice)
// ---------------------------------------------------------------------------

app.listen(PORT, () => {
  console.log(`awpredictapp running on port ${PORT}`);

  // Run the API sync when the server boots up, THEN recalculate league
  // scores — always in that order, since scoring against a stale/missing
  // games table would produce wrong points.
  fetchAndSync()
    .then(() => {
      console.log('Initial Football API sync finished.');
      calculateScores();
    })
    .catch((err) => console.error('Initial sync/calculate failed:', err));
});

// ---------------------------------------------------------------------------
// SCHEDULED SYNC — runs at 00:00, 06:00 and 12:00 London time every day,
// keeping fixtures, kickoff times and league scores up to date without
// needing a server restart.
// Cron format: minute hour day month weekday.
// ---------------------------------------------------------------------------
cron.schedule('0 0,6,12 * * *', () => {
  console.log('Scheduled sync starting...');

  fetchAndSync()
    .then(() => {
      console.log('Scheduled Football API sync finished.');
      calculateScores();
    })
    .catch((err) => console.error('Scheduled sync/calculate failed:', err));
}, {
  timezone: 'Europe/London'
});