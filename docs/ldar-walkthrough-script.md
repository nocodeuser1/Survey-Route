# LDAR walkthrough script

Generated from `src/components/walkthrough/ldarWalkthroughSteps.ts`. Edit the steps file, not this page.

How to start: on the agency dashboard, signed in as the agency owner, press **LDAR walkthrough** on the Camino account (or open `/app?walkthrough=ldar` inside an account). Next/Back on the card, or the arrow keys. **N** shows these talking points on the card (off by default, since the screen may be shared). The list icon jumps to any step. The X ends the tour and puts the app back the way it was.

While the tour runs the app is read-only: nothing saves, no emails or routes are created, and pads named "Example" live only in the browser.

For a teleprompter or slide deck: the app fires `sr:walkthrough-step` (detail: tour, id, index, total) on `window` at every step, and listens for `sr:walkthrough-goto` with `{ id }`, `{ index }` or `{ action: 'next' | 'back' | 'exit' }`. Step ids below are stable.


## Welcome

### 1. Camino LDAR, inside Survey Route  `intro`

On screen: A guided look at LDAR tracking in your own Survey Route account. Every clock and deadline comes from the rules that apply to each site: NSPS OOOOa, OOOOb, Subpart W and Oklahoma 252:100.

Say:
- This is your Survey Route account, the same one we use for your SPCC work.
- LDAR tracking now lives here too, set up as a managed application service.
- Everything you will see is driven by the regulations that apply to each site, not by a generic template.
- Pads marked "Example" are sample records so you can see finished work. Nothing I click today saves.

## Your sites

### 2. SPCC and LDAR in one place  `mode-switch`

On screen: Switch between SPCC and LDAR on the same pads, map and routes. One list of sites, one schedule, one field crew.

Say:
- Same pads you already have here for SPCC.
- One click switches the whole app to LDAR: table, map, routes and reports.
- So a field day can cover SPCC inspections and LDAR surveys on one route.

### 3. Every pad’s LDAR clock at a glance  `site-table`

On screen: Schedule status, open leaks, method and frequency, last survey, next due date and site plan status for every site.

Say:
- Each row is one of your pads with its own LDAR clock.
- Columns show the schedule status, open leaks, OGI or AVO and how often, last survey and next due.
- Click any cell to jump straight to that part of the pad’s record.

### 4. What needs attention  `quick-filters`

On screen: One tap filters to overdue sites, sites due soon or in their startup window, and sites with open leaks.

Say:
- These counts update live as surveys are logged.
- Tap one to filter the list, for example everything overdue or due in the next 30 days.

## Program overview

### 5. The whole program on one screen  `hub-insights`

On screen: Active sites, what is overdue or due within 30 days, open leaks, on-time repairs and estimated emissions from open leaks.

Say:
- This is the program view: one screen for the whole portfolio.
- Filter by region or by regulation on the left.
- Example pads are included so the charts have something to show.

### 6. Survey windows, and a route in one click  `hub-windows`

On screen: Each site’s compliance window, soonest first. Build a field route straight from the sites that are due.

Say:
- Sites are ordered by how soon their window closes.
- Build Route turns the filtered list into an optimized field route for the crew.
- That is the same routing engine we already use for your SPCC visits.

## One site in depth

### 7. Rules and schedule for one pad  `pad-schedule`

On screen: Monitoring frequency, primary method, AVO walk-around clock and the regulations that apply. When several rules apply, the strictest deadline wins. *(example record)*

Say:
- Here is one pad up close. This is an example pad under OOOOa and Oklahoma rules.
- Semi-annual OGI, so the next survey date and the window that opens before it are calculated for you.
- If a site falls under more than one rule, repair deadlines follow the strictest one.

### 8. Survey history  `pad-surveys`

On screen: Every OGI, Method 21 and AVO survey with the inspector, camera, daily QA, weather and leaks found. *(example record)*

Say:
- This is what a finished survey record looks like.
- Inspector, camera, daily QA, weather and leaks found are all kept with the survey.
- This history is what backs up the annual report.

## Field work

### 9. Logging a survey in the field  `log-survey`

On screen: A clean survey takes seconds. When leaks are found, the full form opens with weather, instrument QA and leak tags. *(example record)*

Say:
- This is the form the technician fills out on site, on a phone or tablet, even without signal.
- Clean survey with zero leaks is one quick sign-off.
- This pad has open leaks, so it opens the full form and lists them for re-monitoring.

### 10. Weather and instrument QA  `survey-qa`

On screen: Weather fills in from the site’s location. The OGI camera and its daily QA check are recorded with every survey. *(example record)*

Say:
- Weather is pulled automatically for the pad’s coordinates.
- The camera is picked from your equipment list, and the daily QA check is part of the record.
- If a survey is logged without QA, the app raises a reminder.

## Leak repair

### 11. From leak tag to confirmed repair  `leak-lifecycle`

On screen: Each leak moves through detection, first repair attempt, final repair and re-monitor, with every due date counted from the rules for that site. *(example record)*

Say:
- This example leak was tagged on a thief hatch six days ago.
- The first attempt is logged. The final repair and the re-monitor dates are already calculated.
- Photos and OGI video attach right here.

### 12. Every open leak, soonest deadline first  `hub-leaks`

On screen: Filter by what each leak needs next: first attempt, repair, or re-monitor to confirm it is fixed.

Say:
- All open leaks across every pad, sorted by the next deadline.
- A supervisor can see at a glance what needs a wrench and what needs a re-check.

### 13. Delay of repair, with sign-off  `hub-dor`

On screen: When a repair needs a shutdown or parts, the delay request, reason and planned shutdown date go to an admin for approval.

Say:
- Some repairs cannot happen until a shutdown.
- The technician requests a delay of repair with the reason.
- It keeps its original deadline until an admin approves it, so nothing slips quietly.

## Oversight

### 14. Schedule calendar  `hub-calendar`

On screen: Survey due dates, AVO walk-arounds and repair deadlines on one calendar.

Say:
- Surveys, walk-arounds and repair deadlines on one calendar, so the month can be planned.

### 15. Cameras, analyzers and training  `hub-certs`

On screen: OGI cameras, Method 21 analyzers and technician certifications, with expiration reminders.

Say:
- Your OGI cameras and analyzers live here, along with technician certifications.
- The example training record shows how an upcoming expiration is flagged.

### 16. Site plan and walking path  `pad-site-plan`

On screen: For OOOOb sites, the site plan and the OGI walking path are kept with the pad so every survey follows the same route. *(example record)*

Say:
- OOOOb sites need a site plan with the observation path.
- Survey Route can draw the walking path on the site plan from your SPCC drawing.
- This example pad shows both marked complete.

### 17. Separate schedules on one pad  `pad-inventory`

On screen: Split a pad into sub-sites, such as a compressor on a monthly survey while the wellheads stay quarterly, each with its own map pin and due date. *(example record)*

Say:
- When part of a pad has its own schedule, it gets its own clock and map pin.
- That covers cases where wells on one pad are surveyed separately.

## Saving time

### 18. Many clean surveys at once  `bulk-actions`

On screen: Select several sites and log clean surveys, or set schedules and regulations for all of them, in one step. *(example record)*

Say:
- After a field day with no leaks found, the crew can close out every site at once.
- The same screen sets frequency and regulations for a group of pads.

## Reminders

### 19. Reminders for every regulatory clock  `notifications`

On screen: Email and in-app reminders for startup surveys, routine surveys, AVO walks, repair deadlines, delay of repair, site plans, daily QA, certifications and annual filings.

Say:
- Each person chooses whether they get LDAR reminders.
- Every row is a rule the app watches, with the citation and when reminders go out.
- Click a row to jump to the sites it applies to.

## Reporting

### 20. Annual reports, ready to file  `reports`

On screen: Build the OOOOa and OOOOb annual report workbooks for CEDRI and the Subpart W data from the survey and leak records.

Say:
- At reporting time, these workbooks come straight from the survey and leak records.
- There are also survey logs, leak lists and delay-of-repair logs in Excel, CSV or PDF.

## Getting started

### 21. Bring your history with you  `import`

On screen: Upload spreadsheet exports of sites, surveys, leaks and equipment. Each site is matched to your pads so past history and open leaks carry over.

Say:
- Your existing records come in from spreadsheet exports.
- Sites are matched to your pads by ID, name or location, and you review every match before anything is saved.

## Next

### 22. That’s the LDAR tracker  `handoff`

On screen: Questions before we look at pricing?

Say:
- That is the full loop: schedule, survey, repair, remind and report.
- Any questions on the workflow before we look at pricing?
