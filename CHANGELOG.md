# Changelog

## [Unreleased]

## [1.14.4] - 2026-12-18

- Easier sync server setup with local and remote connection addresses.
- Manage your local sync server directly from the app, with automatic server updates.
- Older unused server addresses are cleared automatically, and number settings stay within valid limits.

## [1.14.3] - 2026-12-14

- Statistics load faster.
- Sync is more reliable when the server is briefly unavailable.

## [1.14.2] - 2026-12-01

- Full Sync shares app rules and calendar settings across devices. It requires an updated sync server.
- Toggle categories in the calendar and stats together. Tracking now recovers from temporary database locks and handles older backups better.

## [1.14.1] - 2026-11-26

- Fix high background CPU usage during automatic sync when AFK history is synced across devices.

## [1.14.0] - 2026-11-24

- Download, start, and manage a sync server from the Desktop Sync screen.
- Connect to your own sync server by hostname or IP address, including custom ports and HTTPS.
- Pair devices as loggers or consumers, and subscribe to loggers for activity history.
- Turning a category off in the calendar sidebar now excludes its activity from Top Apps, totals, and comparisons in day and week statistics.

## [1.13.7] - 2026-11-21

- Install Windows updates in the background and restart automatically after you choose Update now.
- Open the current calendar week when you return from the system tray.
- Use the stable desktop release channel now that the beta channel has been retired.

## [1.13.6] - 2026-11-16

- Cancel manual tracking without recording time.
- Match ordinary text by default, with optional Regex mode, clear warnings, and compact rule controls.
- Sync cancelled timers across devices with an updated sync server.

## [1.13.5] - 2026-11-15

- Sync with your server every minute instead of every five minutes.

## [1.13.4] - 2026-11-01

- Recover from temporary database locks at startup.
- Add auto subcategories and create categories directly from the calendar sidebar.
- Manage auto and manual category rules in one list.
- Categorize manual entries by title, with previews, priorities, and rules for existing entries.

## [1.13.3] - 2026-10-24

- Time-block details show exact window titles and the source device.
- Easier-to-read selected tabs on all themes except Original.
- "Show Notes" is now "Dev mode", adding a preview of Import & export.

## [1.13.2] - 2026-10-23

- Fix manual timer saves occasionally failing with a “database is locked” error.

## [1.13.1] - 2026-10-23

- Track background media playback on Windows.
- Resize both calendar sidebars and see statistics in the minimized right sidebar.

## [1.13.0] - 2026-10-23

- Track background media playback on Windows.
- Resize both calendar sidebars and see statistics in the minimized right sidebar.

## [1.12.7] - 2026-10-21

- Fix the app sometimes closing unexpectedly when devices connect or go to sleep, drivers install, or VPN connections change.
- Support logs now record how the app last closed, including crashes, to help diagnose problems.
- The tracking toggle now matches your theme's colors.

## [1.12.6] - 2026-10-15

- Choose from 18 themes with Dark and Light modes and adjustable brightness.
- Added sorting rules for more games, including Counter-Strike 2, Warframe, ARK: Survival Ascended, and LinkedIn games.
- App Rules now opens to Regex by default.

## [1.12.5] - 2026-10-15

- Share the Notes editor and usage charts with the redesigned Android app.

## [1.12.4] - 2026-10-15

- Choose from six desktop themes, including light mode and extra-dark options, or create and share your own with detailed color controls.
- Settings is now organized into sections you can jump between.
- Add subcategories to manual categories (for example School › Homework, Study, In class). Pick them from a searchable picker; clicking a category opens its subcategories.
- Subcategory time counts toward its category in statistics, with the subcategory shown in the breakdown.
- Different categories can now have subcategories with the same name, and subcategories sync between devices. Requires an updated sync server.
- Sync notes between desktop and mobile, keep both versions of conflicting edits, and retain previous versions on the server.
- Select and copy images in notes, including with a right-click.
- What's New now picks up corrections made after a release.
- Fix new manual time blocks snapping back when dragged to another time or day.

## [1.12.3] - 2026-10-14

- Right-click an app log to see the regex that categorized it, then edit or delete it right there, or jump to it in App Rules with the rule focused.
- The manual timer now syncs live across your devices: start it on your phone and stop it on your desktop, or the other way round. Entries finished on another device appear in your calendar automatically. Requires an updated sync server; manual tracking still works offline.

## [1.12.2] - 2026-10-13

- Edit names and colors for categories, manual categories, and Google Calendars directly from the Sources sidebar; Uncategorized has an editable color and a fixed name.
- Adjust tracked category priority, with editors kept beside their source and inside the viewport even at increased UI scale.
- Hide tracked activity during recorded AFK time by default, separately for each device, and sync AFK history across devices.
- Use Include AFK to inspect grouped away blocks, their recorded sources, confidence, and captured logs without mixing those logs into normal activity.
- Fix overnight activity caused by short AFK recording gaps and keep AFK cards and captured logs within their calendar times.

## [1.12.1] - 2026-10-13

- Patch version update with no feature or behavior changes.

## [1.12.0] - 2026-10-13

- Added AFK detection with multiple sources and optional filtering.
- Redesigned and reorganized Settings.
- Calendar filters now preserve activity history.

## [1.11.11] - 2026-10-13

- Patch version update with no feature or behavior changes.

## [1.11.10] - 2026-10-13

- Drag on the calendar to preview a manual time entry, including future dates. Hold for a one-hour entry, then move or resize it. Single clicks keep their original behavior.
- Manual tracking now uses Categories instead of Projects for work, social, and personal time.
- See what's new after updating, with matching changelog notes on GitHub releases.
