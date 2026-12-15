package voicelive

import (
	"strings"
	"testing"
	"unicode/utf8"
)

func TestEmailCanvasIsTheGmailCanvasShape(t *testing.T) {
	canvas, problem := EmailCanvas(EmailCanvasArguments{
		To:      "amy@example.com； bob@example.org、",
		Subject: " Next Wed  LA airport pickup\n",
		Body:    "\nHi Amy,\n\nCan you pick me up at LAX at 9 am next Wednesday?\n",
	}, "")
	if problem != "" {
		t.Fatalf("problem=%s", problem)
	}
	want := "```\ncanvas: gmail\nto: amy@example.com, bob@example.org\ncc:\nsubject: Next Wed LA airport pickup\nstatus: editing\nlink:\nexternal_id:\n```\n\nHi Amy,\n\nCan you pick me up at LAX at 9 am next Wednesday?\n"
	if canvas.Title != "Next Wed LA airport pickup" || canvas.Markdown != want {
		t.Fatalf("canvas=%+v", canvas)
	}
}

func TestEmailCanvasRefusesWhatTheModelMustFix(t *testing.T) {
	for _, check := range []struct {
		args    EmailCanvasArguments
		problem string
	}{
		// A spoken name is not an address; the model asks for it.
		{EmailCanvasArguments{To: "Amy", Subject: "s", Body: "b"}, "invalid_recipients"},
		{EmailCanvasArguments{Cc: "amy@", Subject: "s", Body: "b"}, "invalid_recipients"},
		// An empty subject or body is missing content, not a bad address.
		{EmailCanvasArguments{To: "tonyzhang@simplexai.com"}, "missing_content"},
		{EmailCanvasArguments{Subject: " ", Body: "b"}, "missing_content"},
		{EmailCanvasArguments{Subject: "s", Body: strings.Repeat("x", MaxEmailBodyRunes+1)}, "body_too_long"},
	} {
		if _, problem := EmailCanvas(check.args, ""); problem != check.problem {
			t.Fatalf("%+v: problem=%q, want %q", check.args, problem, check.problem)
		}
	}
	// The title comes from the subject, bounded.
	canvas, _ := EmailCanvas(EmailCanvasArguments{Subject: "Q3/Q4 " + strings.Repeat("plan", 60), Body: "b"}, "")
	if utf8.RuneCountInString(canvas.Title) > canvasTitleRunes || !strings.HasPrefix(canvas.Title, "Q3/Q4 ") {
		t.Fatalf("title=%q", canvas.Title)
	}
}

func TestEditedEmailCanvasKeepsWhatTheChangeLeavesOut(t *testing.T) {
	fields := map[string]string{
		"to": "amy@example.com", "cc": "", "subject": "Pickup", "status": "draft",
		"link": "https://mail.google.com/mail/#drafts", "external_id": "r-1", "owner": "me",
	}
	body := "Hi Amy,\n\nCan you pick me up?\n"
	subject, cc := "Next Wed LA airport pickup", "bob@example.org"
	markdown, header, problem := EditedEmailCanvas("", fields, body, EditEmailCanvasArguments{Subject: &subject, Cc: cc})
	wantHeader := "```\ncanvas: gmail\nto: amy@example.com\ncc: bob@example.org\nsubject: Next Wed LA airport pickup\nstatus: draft\nlink: https://mail.google.com/mail/#drafts\nexternal_id: r-1\nowner: me\n```\n"
	if problem != "" || markdown != wantHeader+"\nHi Amy,\n\nCan you pick me up?\n" || header != wantHeader {
		t.Fatalf("problem=%q markdown=%q header=%q", problem, markdown, header)
	}
	// A new body replaces the whole body; the header stays.
	newBody := "Hi Amy,\n\n9 am next Wednesday, barbecue is on me!"
	markdown, _, _ = EditedEmailCanvas("", fields, body, EditEmailCanvasArguments{Body: &newBody})
	if !strings.HasSuffix(markdown, "```\n\nHi Amy,\n\n9 am next Wednesday, barbecue is on me!\n") || !strings.Contains(markdown, "subject: Pickup\n") {
		t.Fatalf("markdown=%q", markdown)
	}
	// A spoken name is not an address, and an empty body is no email.
	name, empty := "Bob", " "
	if _, _, problem := EditedEmailCanvas("", fields, body, EditEmailCanvasArguments{To: name}); problem != "invalid_recipients" {
		t.Fatalf("name as recipient: %q", problem)
	}
	if _, _, problem := EditedEmailCanvas("", fields, body, EditEmailCanvasArguments{Body: &empty}); problem != "missing_content" {
		t.Fatalf("empty body: %q", problem)
	}
	// The check covers the email after the change, so a canvas opened with
	// no subject is still missing content when only a recipient changes.
	untitled := map[string]string{"to": "amy@example.com", "subject": ""}
	to := "carol@example.com"
	if _, _, problem := EditedEmailCanvas("", untitled, body, EditEmailCanvasArguments{To: to}); problem != "missing_content" {
		t.Fatalf("recipient change on an untitled canvas: %q", problem)
	}
}

func TestEditedEmailCanvasRecipientChanges(t *testing.T) {
	fields := map[string]string{"to": "amy@example.com", "cc": "bob@example.org", "subject": "Pickup"}
	for _, tc := range []struct {
		name, args, to, cc, problem string
	}{
		{"body with blank addresses", `{"body":"Updated","to":"","cc":" "}`, fields["to"], fields["cc"], ""},
		{"subject with separators", `{"subject":"New","to":", ;","cc":","}`, fields["to"], fields["cc"], ""},
		{"replace only to", `{"to":"dan@example.net","cc":""}`, "dan@example.net", fields["cc"], ""},
		{"clear only to", `{"clear_to":true,"body":"Updated"}`, "", fields["cc"], ""},
		{"clear only cc", `{"clear_cc":"true","cc":""}`, fields["to"], "", ""},
		{"clear both", `{"clear_to":true,"clear_cc":true}`, "", "", ""},
		{"conflicting change", `{"clear_to":true,"to":"dan@example.net"}`, "", "", "conflicting_recipients"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var args EditEmailCanvasArguments
			if err := DecodeArguments(tc.args, &args); err != nil {
				t.Fatal(err)
			}
			_, header, problem := EditedEmailCanvas("", fields, "Original", args)
			want := "\n" + strings.TrimSpace("to: "+tc.to) + "\n" + strings.TrimSpace("cc: "+tc.cc) + "\n"
			if problem != tc.problem || problem == "" && !strings.Contains(header, want) {
				t.Fatalf("header=%q problem=%q", header, problem)
			}
		})
	}
}

func TestFeishuMailCanvasKeepsItsTargetThroughEdits(t *testing.T) {
	canvas, problem := EmailCanvas(EmailCanvasArguments{To: "li@example.com", Subject: "Quote", Body: "Hi Li"}, EmailCanvasFeishu)
	if problem != "" || !strings.HasPrefix(canvas.Markdown, "```\ncanvas: feishu_mail\n") {
		t.Fatalf("canvas = %q problem=%s", canvas.Markdown, problem)
	}
	subject := "Quote v2"
	markdown, header, problem := EditedEmailCanvas(EmailCanvasFeishu, map[string]string{"to": "li@example.com", "subject": "Quote"}, "Hi Li", EditEmailCanvasArguments{Subject: &subject})
	if problem != "" || !strings.HasPrefix(markdown, "```\ncanvas: feishu_mail\n") || !strings.Contains(header, "subject: Quote v2") {
		t.Fatalf("edited = %q header=%q problem=%s", markdown, header, problem)
	}
}

func TestOutlookCanvasKeepsItsTargetThroughEdits(t *testing.T) {
	canvas, problem := EmailCanvas(EmailCanvasArguments{To: "li@example.com", Subject: "Quote", Body: "Hi Li"}, EmailCanvasOutlook)
	if problem != "" || !strings.HasPrefix(canvas.Markdown, "```\ncanvas: outlook\n") {
		t.Fatalf("canvas = %q problem=%s", canvas.Markdown, problem)
	}
	subject := "Quote v2"
	markdown, header, problem := EditedEmailCanvas(EmailCanvasOutlook, map[string]string{"to": "li@example.com", "subject": "Quote"}, "Hi Li", EditEmailCanvasArguments{Subject: &subject})
	if problem != "" || !strings.HasPrefix(markdown, "```\ncanvas: outlook\n") || !strings.Contains(header, "subject: Quote v2") {
		t.Fatalf("edited = %q header=%q problem=%s", markdown, header, problem)
	}
}
