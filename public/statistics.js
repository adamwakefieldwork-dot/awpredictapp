// Fetches the logged-in user's personal statistics for the current league
// and renders them as cards, an accuracy bar, a weekly bar chart and a
// per-team table. All the number-crunching happens on the server
// (/api/statistics) — this file only displays the result.
//
// Everything is built with DOM elements + textContent rather than HTML
// strings, so nothing coming back from the API can ever be interpreted as
// markup.

const statusEl = document.getElementById('stats-status');
const contentEl = document.getElementById('stats-content');

// ---------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------
function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
}

function ordinal(n) {
    const suffixes = ['th', 'st', 'nd', 'rd'];
    const v = n % 100;
    return n + (suffixes[(v - 20) % 10] || suffixes[v] || suffixes[0]);
}

function plural(count, singular, pluralWord) {
    return `${count} ${count === 1 ? singular : (pluralWord || singular + 's')}`;
}

function statCard(label, value, sub, modifier) {
    const card = el('div', modifier ? `stat-card ${modifier}` : 'stat-card');
    card.appendChild(el('div', 'stat-label', label));
    card.appendChild(el('div', 'stat-value', value));
    if (sub) card.appendChild(el('div', 'stat-sub', sub));
    return card;
}

function crestImage(url, name, className) {
    const img = el('img', className);
    img.src = url;
    img.alt = `${name} crest`;
    img.onerror = () => { img.style.visibility = 'hidden'; };
    return img;
}

function breakdownText(item) {
    return `${item.perfect} perfect · ${item.correct} correct · ${item.wrong} wrong`;
}

// ---------------------------------------------------------------------
// Load
// ---------------------------------------------------------------------
async function loadStatistics() {
    statusEl.textContent = 'Loading...';
    statusEl.style.display = 'block';
    contentEl.style.display = 'none';

    try {
        const res = await fetch('/api/statistics');
        const data = await res.json();

        if (!res.ok) {
            statusEl.textContent = data.error || 'Failed to load';
            return;
        }

        if (!data.hasData) {
            statusEl.textContent = 'No scored predictions yet — your stats will appear once some of your predicted games have finished.';
            return;
        }

        renderSummary(data);
        renderAccuracy(data);
        renderWeekCards(data);
        renderWeekChart(data);
        renderTeamCards(data);
        renderHabits(data);
        renderTeamTable(data);
        initTeamCompare(data);

        statusEl.style.display = 'none';
        contentEl.style.display = 'block';

    } catch (err) {
        statusEl.textContent = 'Network error — try again';
    }
}

// ---------------------------------------------------------------------
// Overview cards
// ---------------------------------------------------------------------
function renderSummary(data) {
    const s = data.summary;
    const container = document.getElementById('summary-cards');
    container.replaceChildren();

    container.appendChild(statCard('Total points', String(s.totalPoints)));

    if (s.rank !== null) {
        container.appendChild(
            statCard('League position', ordinal(s.rank), `out of ${plural(s.members, 'player')}`)
        );
    }

    container.appendChild(
        statCard('Games scored', String(s.gamesScored), `from ${plural(s.predictionsMade, 'prediction')} made`)
    );

    container.appendChild(
        statCard(
            'Average per gameweek',
            s.avgPointsPerWeek !== null ? String(s.avgPointsPerWeek) : '—',
            s.avgPointsPerWeek !== null ? 'points, completed gameweeks only' : 'no completed gameweeks yet'
        )
    );

    if (s.pendingPredictions > 0) {
        container.appendChild(
            statCard('Still to be played', String(s.pendingPredictions), 'predictions waiting for a result')
        );
    }
}

// ---------------------------------------------------------------------
// Accuracy: stacked bar + legend
// ---------------------------------------------------------------------
function renderAccuracy(data) {
    const a = data.accuracy;
    const total = a.perfect + a.correct + a.wrong;
    const container = document.getElementById('accuracy-section');
    container.replaceChildren();

    const bar = el('div', 'accuracy-bar');
    const segments = [
        ['seg-perfect', a.perfect],
        ['seg-correct', a.correct],
        ['seg-wrong', a.wrong]
    ];
    for (const [cls, count] of segments) {
        if (count === 0) continue;
        const seg = el('div', `accuracy-seg ${cls}`);
        seg.style.width = `${(count / total) * 100}%`;
        bar.appendChild(seg);
    }
    container.appendChild(bar);

    const legend = el('div', 'accuracy-legend');
    const items = [
        ['seg-perfect', `Perfect: ${a.perfect}`],
        ['seg-correct', `Correct result: ${a.correct}`],
        ['seg-wrong', `Wrong: ${a.wrong}`]
    ];
    for (const [cls, text] of items) {
        const item = el('div', 'legend-item');
        item.appendChild(el('span', `legend-dot ${cls}`));
        item.appendChild(el('span', null, text));
        legend.appendChild(item);
    }
    container.appendChild(legend);

    const cards = el('div', 'stat-grid');
    cards.style.marginTop = '16px';
    cards.appendChild(
        statCard('Perfect accuracy', `${a.perfectPct}%`, 'how often you nail the exact score')
    );
    cards.appendChild(
        statCard('Outcome accuracy', `${a.outcomePct}%`, 'how often you get the right result')
    );
    container.appendChild(cards);
}

// ---------------------------------------------------------------------
// Best / worst gameweek
// ---------------------------------------------------------------------
function weekCard(label, week, modifier) {
    return statCard(
        label,
        `Gameweek ${week.gameweek}`,
        `${plural(week.points, 'point')} from ${plural(week.scored, 'game')} — ${breakdownText(week)}`,
        modifier
    );
}

function renderWeekCards(data) {
    const container = document.getElementById('week-cards');
    const noteEl = document.getElementById('week-note');
    container.replaceChildren();
    noteEl.textContent = '';

    if (!data.bestWeek || !data.worstWeek) {
        container.appendChild(
            statCard('No completed gameweeks yet', '—', 'best and worst weeks appear once a whole gameweek has finished')
        );
        return;
    }

    container.appendChild(weekCard('Best gameweek', data.bestWeek, 'best'));
    container.appendChild(weekCard('Worst gameweek', data.worstWeek, 'worst'));

    if (data.eligibleWeekCount < 2) {
        noteEl.textContent = 'Only one gameweek has been completed so far, so best and worst are the same week.';
    } else {
        noteEl.textContent = 'Only completed gameweeks are counted, so a half-played week never skews these.';
    }
}

// ---------------------------------------------------------------------
// Weekly points bar chart
// ---------------------------------------------------------------------
function renderWeekChart(data) {
    const container = document.getElementById('week-chart');
    container.replaceChildren();

    const MAX_BAR_PX = 150;
    const maxPoints = Math.max(1, ...data.weeks.map((w) => w.points));

    for (const week of data.weeks) {
        const col = el('div', 'week-col');
        col.title = `Gameweek ${week.gameweek}: ${plural(week.points, 'point')} from ${plural(week.scored, 'scored game')}`;

        col.appendChild(el('div', 'week-value', String(week.points)));

        let barClass = 'week-bar';
        if (!week.complete) barClass += ' partial';
        else if (data.bestWeek && week.gameweek === data.bestWeek.gameweek) barClass += ' best';
        else if (data.worstWeek && week.gameweek === data.worstWeek.gameweek) barClass += ' worst';

        const bar = el('div', barClass);
        bar.style.height = `${Math.max(2, (week.points / maxPoints) * MAX_BAR_PX)}px`;
        col.appendChild(bar);

        col.appendChild(el('div', 'week-label', `GW${week.gameweek}`));
        container.appendChild(col);
    }
}

// ---------------------------------------------------------------------
// Team cards (best points / toughest to predict)
// ---------------------------------------------------------------------
function teamCard(label, team, valueText, modifier) {
    const card = el('div', modifier ? `stat-card ${modifier}` : 'stat-card');
    card.appendChild(el('div', 'stat-label', label));

    const row = el('div', 'stat-team');
    if (team.crest) row.appendChild(crestImage(team.crest, team.name, 'stat-team-crest'));

    const text = el('div');
    text.appendChild(el('div', 'stat-team-name', team.name));
    text.appendChild(el('div', 'stat-value', valueText));
    row.appendChild(text);
    card.appendChild(row);

    card.appendChild(
        el('div', 'stat-sub', `${breakdownText(team)} (${plural(team.games, 'game')})`)
    );
    return card;
}

function renderTeamCards(data) {
    const container = document.getElementById('team-cards');
    container.replaceChildren();

    if (data.bestTeam) {
        container.appendChild(
            teamCard('Team that scored you the most', data.bestTeam, plural(data.bestTeam.points, 'point'), 'best')
        );
    }

    if (data.toughestTeam) {
        const hitPct = Math.round(data.toughestTeam.hitRate * 100);
        container.appendChild(
            teamCard('Toughest team to predict', data.toughestTeam, `${hitPct}% hit rate`, 'worst')
        );
    }
}

// ---------------------------------------------------------------------
// Streaks, wildcards and prediction habits
// ---------------------------------------------------------------------
function renderHabits(data) {
    const container = document.getElementById('habit-cards');
    container.replaceChildren();

    container.appendChild(
        statCard('Current streak', String(data.streaks.current), 'right results in a row (perfect or correct)')
    );
    container.appendChild(
        statCard('Best streak', String(data.streaks.best), 'longest run of right results')
    );

    const w = data.wildcards;
    if (w.used > 0) {
        container.appendChild(
            statCard(
                'Wildcards won',
                `${w.won} / ${w.played}`,
                `${plural(w.points, 'point')} from wildcards` + (w.used > w.played ? ` (${w.used - w.played} still to play)` : '')
            )
        );
    } else {
        container.appendChild(statCard('Wildcards won', '—', 'no wildcards used yet'));
    }

    const h = data.habits;
    if (h.favouriteScoreline) {
        container.appendChild(
            statCard('Favourite scoreline', h.favouriteScoreline.score, `predicted ${plural(h.favouriteScoreline.count, 'time')}`)
        );
    }

    if (h.avgPredictedGoals !== null) {
        container.appendChild(
            statCard('Goals per game', `${h.avgPredictedGoals} vs ${h.avgActualGoals}`, 'what you predict vs what actually happens')
        );
    }
}

// ---------------------------------------------------------------------
// Results by team table
// ---------------------------------------------------------------------
function renderTeamTable(data) {
    const body = document.getElementById('team-table-body');
    body.replaceChildren();

    for (const team of data.teams) {
        const tr = el('tr');

        const nameCell = el('td', 'team-cell');
        const inner = el('div', 'team-cell-inner');
        if (team.crest) inner.appendChild(crestImage(team.crest, team.name, 'team-table-crest'));
        inner.appendChild(el('span', null, team.name));
        nameCell.appendChild(inner);
        tr.appendChild(nameCell);

        tr.appendChild(el('td', null, String(team.games)));
        tr.appendChild(el('td', null, String(team.perfect)));
        tr.appendChild(el('td', null, String(team.correct)));
        tr.appendChild(el('td', null, String(team.wrong)));
        tr.appendChild(el('td', 'points-cell', String(team.points)));

        body.appendChild(tr);
    }
}


// ---------------------------------------------------------------------
// TEAM COMPARISON
// Pick a team, see your last 5 / 10 predictions for their games next to
// what actually happened, and how far off you were.
// ---------------------------------------------------------------------
const compareTeamSelect = document.getElementById('compare-team');
const compareLimitSelect = document.getElementById('compare-limit');
const compareStatusEl = document.getElementById('compare-status');
const compareSummaryEl = document.getElementById('compare-summary');
const compareTableWrap = document.getElementById('compare-table-wrap');
const compareTableBody = document.getElementById('compare-table-body');
const compareLegendEl = document.getElementById('compare-legend');

const COMPARE_HINT = 'Choose a team to compare your predictions with what actually happened.';

let compareListenersAttached = false;
let compareRequestId = 0; // lets us ignore a slow response that arrives after a newer one

function signed(n) {
    return n > 0 ? `+${n}` : String(n);
}

function formatCompareDate(utcDateString) {
    return new Date(utcDateString).toLocaleDateString('en-GB', {
        weekday: 'short',
        day: 'numeric',
        month: 'short'
    });
}

// Fills the team dropdown from the teams you have scored predictions for,
// and preselects your favourite team if you've picked one.
function initTeamCompare(data) {
    compareTeamSelect.replaceChildren();

    const placeholder = el('option', null, 'Choose a team…');
    placeholder.value = '';
    compareTeamSelect.appendChild(placeholder);

    const alphabetical = [...data.teams].sort((a, b) => a.name.localeCompare(b.name));
    for (const team of alphabetical) {
        const option = el('option', null, team.name);
        option.value = String(team.id);
        compareTeamSelect.appendChild(option);
    }

    if (!compareListenersAttached) {
        compareTeamSelect.addEventListener('change', loadTeamComparison);
        compareLimitSelect.addEventListener('change', loadTeamComparison);
        compareListenersAttached = true;
    }

    if (data.favouriteTeamId && data.teams.some((t) => t.id === data.favouriteTeamId)) {
        compareTeamSelect.value = String(data.favouriteTeamId);
    }

    loadTeamComparison();
}

function clearComparison() {
    compareSummaryEl.replaceChildren();
    compareTableBody.replaceChildren();
    compareTableWrap.style.display = 'none';
    compareLegendEl.style.display = 'none';
}

async function loadTeamComparison() {
    const teamId = compareTeamSelect.value;
    const limit = compareLimitSelect.value;
    const requestId = ++compareRequestId;

    clearComparison();

    if (!teamId) {
        compareStatusEl.textContent = COMPARE_HINT;
        return;
    }

    compareStatusEl.textContent = 'Loading...';

    try {
        const res = await fetch(
            `/api/statistics/team/${encodeURIComponent(teamId)}?limit=${encodeURIComponent(limit)}`
        );
        const result = await res.json();

        if (requestId !== compareRequestId) return; // a newer selection has taken over

        if (!res.ok) {
            compareStatusEl.textContent = result.error || 'Failed to load';
            return;
        }

        renderComparison(result);

    } catch (err) {
        if (requestId !== compareRequestId) return;
        compareStatusEl.textContent = 'Network error — try again';
    }
}

// "you predict X more/fewer than actually happens", or "about right".
function tendencyText(predicted, actual, moreMeans, fewerMeans) {
    const diff = Math.round((predicted - actual) * 10) / 10;
    if (Math.abs(diff) < 0.25) return 'about right on average';
    return diff > 0
        ? `${Math.abs(diff)} ${moreMeans}`
        : `${Math.abs(diff)} ${fewerMeans}`;
}

function renderComparison(result) {
    const team = result.team;
    const s = result.summary;

    if (result.games.length === 0) {
        compareStatusEl.textContent = `No finished games for ${team.name} yet.`;
        return;
    }

    compareStatusEl.textContent =
        `Showing the last ${plural(result.games.length, 'finished game')} for ${team.name}, newest first.`;

    // ----- summary cards (only games you actually predicted) -----
    if (s.predictedGames === 0) {
        compareSummaryEl.appendChild(
            statCard('No predictions', '—', `you didn't predict any of ${team.name}'s last ${plural(result.games.length, 'game')}`)
        );
    } else {
        compareSummaryEl.appendChild(
            statCard('Right results', `${s.perfect + s.correct} / ${s.predictedGames}`, `${s.perfect} perfect · ${s.correct} correct · ${s.wrong} wrong`)
        );
        compareSummaryEl.appendChild(
            statCard('Average goals off', String(s.avgGoalsOff), 'per game, both teams combined (0 = always exact)')
        );
        compareSummaryEl.appendChild(
            statCard(
                `Goals scored by ${team.name}`,
                `${s.avgPredictedFor} vs ${s.avgActualFor}`,
                `you predicted vs actual per game — ${tendencyText(s.avgPredictedFor, s.avgActualFor, 'more than they scored', 'fewer than they scored')}`
            )
        );
        compareSummaryEl.appendChild(
            statCard(
                `Goals conceded by ${team.name}`,
                `${s.avgPredictedAgainst} vs ${s.avgActualAgainst}`,
                `you predicted vs actual per game — ${tendencyText(s.avgPredictedAgainst, s.avgActualAgainst, 'more than they conceded', 'fewer than they conceded')}`
            )
        );
    }

    // ----- one row per game -----
    for (const g of result.games) {
        const rowClass = g.hasPick ? `row-${g.outcome}` : 'row-nopick';
        const tr = el('tr', rowClass);

        // Date (+ gameweek underneath)
        const dateCell = el('td', null, formatCompareDate(g.date));
        dateCell.appendChild(el('span', 'date-sub', `GW ${g.gameweek}`));
        tr.appendChild(dateCell);

        // Match: crest, name, v, name, crest — the chosen team in bold
        const matchCell = el('td', 'match-cell');
        const inner = el('div', 'match-inner');
        if (g.hometeamcrest) inner.appendChild(crestImage(g.hometeamcrest, g.hometeamname, 'compare-crest'));
        inner.appendChild(el('span', g.teamIsHome ? 'match-team selected' : 'match-team', g.hometeamname));
        inner.appendChild(el('span', 'match-sep', 'v'));
        inner.appendChild(el('span', g.teamIsHome ? 'match-team' : 'match-team selected', g.awayteamname));
        if (g.awayteamcrest) inner.appendChild(crestImage(g.awayteamcrest, g.awayteamname, 'compare-crest'));
        matchCell.appendChild(inner);
        tr.appendChild(matchCell);

        // Your pick (★ if it was a wildcard)
        const pickCell = el('td', 'score-cell', g.hasPick ? `${g.predhome} - ${g.predaway}` : '—');
        if (g.wildcard) {
            const star = el('span', 'wildcard-star', '★');
            star.title = 'Wildcard used';
            pickCell.appendChild(star);
        }
        tr.appendChild(pickCell);

        // Actual score
        tr.appendChild(el('td', 'score-cell', `${g.acthome} - ${g.actaway}`));

        // Outcome badge
        const outcomeCell = el('td');
        if (g.hasPick) {
            const labels = { perfect: 'Perfect', correct: 'Correct', wrong: 'Wrong' };
            outcomeCell.appendChild(el('span', `badge badge-${g.outcome}`, labels[g.outcome]));
        } else {
            outcomeCell.appendChild(el('span', 'badge badge-nopick', 'No pick'));
        }
        tr.appendChild(outcomeCell);

        // Off by: total goals out, with each side underneath
        const offCell = el('td');
        if (g.hasPick) {
            offCell.textContent = g.goalsOff === 0 ? 'Exact' : plural(g.goalsOff, 'goal');
            if (g.goalsOff !== 0) {
                offCell.appendChild(el('span', 'off-sub', `Home ${signed(g.homeDiff)} · Away ${signed(g.awayDiff)}`));
            }
        } else {
            offCell.textContent = '—';
        }
        tr.appendChild(offCell);

        // Points
        tr.appendChild(el('td', 'points-cell', g.hasPick ? String(g.points) : '—'));

        compareTableBody.appendChild(tr);
    }

    compareTableWrap.style.display = 'block';
    compareLegendEl.style.display = 'block';
}

loadStatistics();