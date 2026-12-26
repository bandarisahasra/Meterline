# Metrics

People will use Haggle a few times a year, around a billing surprise or a model launch. Daily active users would measure the wrong thing.

## North Star metric
**Qualified reports per week:** saved reports that show more than $1,000 a month of savings and include an email address.

Why: it counts the people Meterline actually sells to (large workloads with real savings), it requires the user to have seen the results and still want to continue, and it only grows if the tool is both found and trusted.

## Three input metrics
1. **Visitor to report rate:** the share of visitors who finish the form and see results. It shows whether the form and the plain-English box are easy enough.
2. **Report to email rate:** the share of reports where the visitor saves it. It shows whether the results look credible.
3. **Shared report visits:** visits from other people to shared report links per report created. It measures the growth loop; 0.3 would mean about three new visitors for every ten reports created.

## What I would instrument first
Four events, with no personal data in the event itself: report created (with savings band), email submitted, call button clicked, and public report page opened (with whether it came from a share link). Also the intake outcome (success, fallback, rate-limited), so I can see how often the AI path works.

## What number would make me change direction
- If fewer than 5% of reports show over $1,000 a month in savings after 300 reports, the audience is too small. I would move the focus to larger teams and give up on indie developers.
- If report to email stays below 4%, the results are not credible enough to act on. I would add proof, such as sources beside each recommendation, before pushing for more traffic.
- If shared report visits stay under 0.1 per report after 100 shares, the growth loop does not work, and I would drop the loop in favour of direct outreach.
