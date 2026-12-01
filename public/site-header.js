// Handles the site header, shared across every page that uses it:
//   1. Builds the nav links from ONE list (so adding a new page means
//      adding a single line below, not editing every HTML file)
//   2. The hamburger menu toggle
//   3. The league dropdown
//   4. Showing/hiding the "League Settings" link

// ---------------------------------------------------------------------
// NAV LINKS — the single source of truth. To add a new page to the
// menu, add one line here. Order here = order in the menu.
// ---------------------------------------------------------------------
const NAV_LINKS = [
    { href: '/app/your-scores.html',    label: 'Your Scores' },
    { href: '/app/all-scores.html',     label: 'All Scores' },
    { href: '/app/dashboard.html',      label: 'Dashboard' },
    { href: '/app/statistics.html',     label: 'Statistics' },
    { href: '/app/user-settings.html',  label: 'User Settings' },
    // id is needed so the visibility logic further down can find this link
    { href: '/app/league-settings.html', label: 'League Settings', id: 'league-settings-link' }
];

// Replaces whatever links are hard-coded inside <nav id="main-nav"> with
// the list above, and marks the link for the current page as active.
// Pages that still contain their own hard-coded links keep working — they
// simply get replaced with this (identical, plus any new) set.
function buildNav() {
    const mainNav = document.getElementById('main-nav');
    if (!mainNav) return;

    const currentPath = window.location.pathname;

    mainNav.replaceChildren();

    for (const link of NAV_LINKS) {
        const a = document.createElement('a');
        a.href = link.href;
        a.textContent = link.label;
        a.className = currentPath === link.href ? 'nav-link active-tab' : 'nav-link';
        if (link.id) a.id = link.id;
        mainNav.appendChild(a);
    }
}

buildNav();

// ---------------------------------------------------------------------
// HAMBURGER MENU
// ---------------------------------------------------------------------
const navToggle = document.getElementById('nav-toggle');
const mainNav = document.getElementById('main-nav');

if (navToggle && mainNav) {
    navToggle.addEventListener('click', () => {
        mainNav.classList.toggle('nav-open');
    });
}

// ---------------------------------------------------------------------
// LEAGUE DROPDOWN + LEAGUE SETTINGS NAV VISIBILITY
//
// "League Settings" shows if EITHER of these is true:
//   1. The user owns the currently selected league (they need somewhere
//      to manage it), OR
//   2. League creation is switched on site-wide (everyone needs a way
//      to reach the "Create a League" section, even if they don't own
//      anything yet).
// It only hides when NEITHER is true — a non-owner with creation
// switched off has no reason to be on this page at all.
// ---------------------------------------------------------------------

// Replaces the dropdown's contents with a single placeholder message.
function setDropdownMessage(dropdown, message) {
    dropdown.replaceChildren();
    const option = document.createElement('option');
    option.textContent = message;
    dropdown.appendChild(option);
}

async function loadLeagues() {
    const dropdown = document.getElementById('league-dropdown');

    let currentLeagueIsOwned = false;

    if (dropdown) {
        try {
            const res = await fetch('/api/leagues');
            const data = await res.json();

            if (!res.ok) {
                setDropdownMessage(dropdown, 'Error loading leagues');
            } else if (data.leagues.length === 0) {
                setDropdownMessage(dropdown, 'No leagues joined');
            } else {
                // Built with DOM elements + textContent rather than an HTML
                // string: league names are typed by users, so inserting one
                // into HTML would let a league owner name their league with
                // markup/script that then runs for every member.
                dropdown.replaceChildren();
                for (const league of data.leagues) {
                    const option = document.createElement('option');
                    option.value = league.id;
                    option.textContent = league.name;
                    option.selected = league.id === data.currentleague;
                    dropdown.appendChild(option);
                }

                const current = data.leagues.find((l) => l.id === data.currentleague);
                currentLeagueIsOwned = !!(current && current.owner === 'yes');
            }

        } catch (err) {
            setDropdownMessage(dropdown, 'Network error');
        }
    }

    await updateLeagueSettingsVisibility(currentLeagueIsOwned);
}

async function updateLeagueSettingsVisibility(currentLeagueIsOwned) {
    const settingsLink = document.getElementById('league-settings-link');
    if (!settingsLink) return; // page doesn't have this link at all — nothing to do

    let allowLeagueCreation = false;

    try {
        const res = await fetch('/api/app-config');
        const config = await res.json();
        allowLeagueCreation = !!config.allowLeagueCreation;
    } catch (err) {
        // If this check fails, fall back to ownership-only visibility —
        // fail closed on the extra permission, not on the base case.
    }

    const shouldShow = currentLeagueIsOwned || allowLeagueCreation;
    settingsLink.style.display = shouldShow ? '' : 'none';
}

loadLeagues();