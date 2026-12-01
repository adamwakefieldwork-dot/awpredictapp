// Three independent forms on this page — username, favourite team and
// password — each with their own button and message element, so a problem
// with one doesn't affect feedback for the others.

function showMessage(el, text, type) {
    el.textContent = text;
    el.className = `save-message ${type}`;
}

// --- CHANGE USERNAME ---
document.getElementById('username-save-button').addEventListener('click', async () => {
    const newUsername = document.getElementById('new-username').value;
    const messageEl = document.getElementById('username-message');

    if (!newUsername) {
        showMessage(messageEl, 'Enter a new username', 'error');
        return;
    }

    try {
        const res = await fetch('/api/change-username', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ newUsername })
        });

        const data = await res.json();

        if (!res.ok) {
            showMessage(messageEl, data.error || 'Failed to update username', 'error');
            return;
        }

        showMessage(messageEl, 'Username updated!', 'success');
        document.getElementById('new-username').value = '';

    } catch (err) {
        showMessage(messageEl, 'Network error — try again', 'error');
    }
});

// --- FAVOURITE TEAM ---
const teamSelect = document.getElementById('team-select');
const crestPreview = document.getElementById('team-crest-preview');
let teamsById = {};

// Shows the crest of whichever team is currently selected in the
// dropdown (hidden when "No team selected" is chosen).
function updateCrestPreview() {
    const team = teamsById[teamSelect.value];

    if (team && team.crest) {
        crestPreview.src = team.crest;
        crestPreview.alt = `${team.name} crest`;
        crestPreview.style.display = 'inline-block';
    } else {
        crestPreview.style.display = 'none';
    }
}

// Fills the dropdown with every team, then selects the user's saved pick.
async function loadTeamSettings() {
    const messageEl = document.getElementById('team-message');

    try {
        const [teamsRes, mineRes] = await Promise.all([
            fetch('/api/teams'),
            fetch('/api/favourite-team')
        ]);

        if (!teamsRes.ok || !mineRes.ok) {
            showMessage(messageEl, 'Could not load teams', 'error');
            return;
        }

        const { teams } = await teamsRes.json();
        const { teamId } = await mineRes.json();

        for (const team of teams) {
            teamsById[team.id] = team;

            const option = document.createElement('option');
            option.value = team.id;
            option.textContent = team.name;
            teamSelect.appendChild(option);
        }

        teamSelect.value = teamId ?? '';
        updateCrestPreview();

    } catch (err) {
        showMessage(messageEl, 'Could not load teams', 'error');
    }
}

teamSelect.addEventListener('change', updateCrestPreview);

document.getElementById('team-save-button').addEventListener('click', async () => {
    const messageEl = document.getElementById('team-message');

    // Empty selection = clear the favourite team (sent as null)
    const teamId = teamSelect.value ? Number(teamSelect.value) : null;

    try {
        const res = await fetch('/api/favourite-team', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ teamId })
        });

        const data = await res.json();

        if (!res.ok) {
            showMessage(messageEl, data.error || 'Failed to save team', 'error');
            return;
        }

        showMessage(messageEl, 'Team saved!', 'success');

    } catch (err) {
        showMessage(messageEl, 'Network error — try again', 'error');
    }
});

loadTeamSettings();

// --- CHANGE PASSWORD ---
document.getElementById('password-save-button').addEventListener('click', async () => {
    const currentPassword = document.getElementById('current-password').value;
    const newPassword = document.getElementById('new-password').value;
    const confirmNewPassword = document.getElementById('confirm-new-password').value;
    const messageEl = document.getElementById('password-message');

    if (!currentPassword || !newPassword || !confirmNewPassword) {
        showMessage(messageEl, 'Fill in all password fields', 'error');
        return;
    }

    // Client-side convenience check only — same reasoning as the
    // signup page's password-match check. The server never trusts
    // this; it separately verifies currentPassword itself.
    if (newPassword !== confirmNewPassword) {
        showMessage(messageEl, 'New passwords do not match', 'error');
        return;
    }

    try {
        const res = await fetch('/api/change-password', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ currentPassword, newPassword })
        });

        const data = await res.json();

        if (!res.ok) {
            showMessage(messageEl, data.error || 'Failed to update password', 'error');
            return;
        }

        showMessage(messageEl, 'Password updated!', 'success');
        document.getElementById('current-password').value = '';
        document.getElementById('new-password').value = '';
        document.getElementById('confirm-new-password').value = '';

    } catch (err) {
        showMessage(messageEl, 'Network error — try again', 'error');
    }
});