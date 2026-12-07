"""Builds a sample specification (.docx) for a fictional product, used by the tests."""
import sys
from docx import Document

out = sys.argv[1]
d = Document()
d.add_heading("AcmeConnect Scheduled Callback FS", 0)
d.add_paragraph("Version 1.3. Prepared by Business Analysis team.")

d.add_heading("1 Introduction", level=1)
d.add_paragraph("This document describes the Scheduled Callback feature for the AcmeConnect Agent Workspace and Supervisor console.")

d.add_heading("2 Roles and Permissions", level=1)
t = d.add_table(rows=4, cols=3)
rows = [("Role", "Can create callback", "Can reassign callback"),
        ("Agent", "Yes", "No"),
        ("Supervisor", "Yes", "Yes"),
        ("Admin", "No", "Yes")]
for r, vals in enumerate(rows):
    for c, v in enumerate(vals):
        t.cell(r, c).text = v

d.add_heading("3 Callback Creation", level=1)
d.add_heading("3.1 Fields", level=2)
t = d.add_table(rows=5, cols=4)
rows = [("Field Name", "Type", "Mandatory", "Validation"),
        ("Customer Number", "Phone", "Yes", "10 digit Indian mobile number starting with 6 to 9"),
        ("Callback Date Time", "DateTime", "Yes", "Must be at least 15 minutes in the future and within 30 days"),
        ("Notes", "Text", "No", "Maximum 500 characters"),
        ("Queue", "Dropdown", "Yes", "Only queues mapped to the agent")]
for r, vals in enumerate(rows):
    for c, v in enumerate(vals):
        t.cell(r, c).text = v

p = d.add_paragraph()
p.add_run("Validation Messages").bold = True
d.add_paragraph("If the date is in the past the system shows: Callback time must be in the future.")
d.add_paragraph("If the number is invalid the system shows: Enter a valid 10 digit mobile number.")

d.add_heading("4 Callback Retry Rules", level=1)
d.add_paragraph("When the customer does not answer, the dialer retries the callback.")
d.add_paragraph("Maximum retry attempts: 3.", style="List Bullet")
d.add_paragraph("Retry interval: 10 minutes between attempts.", style="List Bullet")
d.add_paragraph("After the last failed attempt the callback status becomes Failed and the supervisor is notified.", style="List Bullet")

p = d.add_paragraph()
p.add_run("4.2 Busy and DND Handling").bold = True
d.add_paragraph("If the number is on the DND list the callback is not dialed and status becomes Blocked DND.")

d.add_heading("5 Ownership and Reassignment", level=1)
d.add_paragraph("A callback is owned by the agent who created it. If the agent is offline at the scheduled time, the callback moves to the queue and any available agent in that queue can take it.")
d.add_paragraph("Supervisors can reassign any callback from the Supervisor console. Reassignment is logged in the audit trail with the old owner, new owner, time and supervisor name.")

d.add_heading("6 IVR Integration", level=1)
d.add_paragraph("Customers can request a callback from the IVR by pressing 2 in the main menu. The IVR captures the caller ID as the Customer Number and schedules the callback for the next available slot.")

d.add_heading("7 Reports", level=1)
d.add_paragraph("The Callback Summary report shows total scheduled, completed, failed and blocked callbacks per queue per day. Data is retained for 13 months.")
d.save(out)
print("wrote", out)
