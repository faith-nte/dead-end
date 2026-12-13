# Fenn CRM — Business discovery

Working draft | 13 December 2026

## 1. Why change?
Replace a recurring third-party CRM subscription with an owned system while preserving essential business operations. Develop practical engineering experience. No known functional limitation drives the change.

## 2. Product requirements
Agency administration, up to three sub-accounts initially, admin and user roles, configurable contact access, contacts, calendars, inbox, subscriptions, funnels, branded domains, email and visual trigger/action automation. Only the owner needs access at launch; multi-tenant implementation scope remains open.

## 3. Delivery approach
Use SDLC with iterative Double Diamond discovery and design; prioritise with MoSCoW. Use Jira for backlog and acceptance criteria, GitHub for version control and AWS Lightsail as preferred hosting subject to review. Existing code is an exploratory prototype to review before implementation.

## 4. January 2027 first release
Target deployment 10 January; review 13 January. Dates are targets, not guarantees. Prioritise business continuity over a full CRM replacement.

### Must have
- One branded, customisable booking page.
- Google Calendar availability checks, synchronisation and double-booking prevention.
- Capture name, email, phone and reason for booking; persist contact and appointment and immediately surface activity in the inbox.
- Automatic Google Meet links, confirmation and cancellation/rescheduling links.
- Email and SMS reminders 24 hours, one hour and 15 minutes before appointments; preferred SMS provider Amazon SNS, subject to validation.
- Basic appointment view and secure owner access.

### Later releases
Drag-and-drop funnel editor (Should Have); multiple calendars (Could Have); additional users, subscriptions and visual workflow automation to be prioritised later.

## 5. Open decisions and release checks
Review existing code, data handling, migration and retention, security, budget, net savings and measurable acceptance criteria. Export necessary existing data before cancellation and validate the complete booking journey before switching traffic. No final architecture or Jira backlog approved.

Public portfolio version: internal financial details, customer records, credentials and private links excluded.
