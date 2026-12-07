//! Conservative, review-only import. Extraction is never publication.
use crate::models::{Choice, Question};
use serde::Serialize;
use std::io::Write;
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

#[derive(Debug, Serialize)]
pub struct ImportResult {
    pub title: String,
    pub questions: Vec<Question>,
    pub warnings: Vec<String>,
}

fn numbered_question(line: &str) -> Option<&str> {
    let trimmed = line.trim();
    let trimmed = trimmed
        .strip_prefix("Question ")
        .or_else(|| trimmed.strip_prefix("QUESTION "))
        .or_else(|| trimmed.strip_prefix("Q."))
        .or_else(|| trimmed.strip_prefix("q."))
        .or_else(|| trimmed.strip_prefix('Q'))
        .or_else(|| trimmed.strip_prefix('q'))
        .unwrap_or(trimmed)
        .trim_start();
    let end = trimmed.find(|c: char| !c.is_ascii_digit())?;
    if end == 0 || end > 3 {
        return None;
    }
    let tail = &trimmed[end..];
    let tail = tail
        .strip_prefix('.')
        .or_else(|| tail.strip_prefix(')'))
        .or_else(|| tail.strip_prefix(':'))?;
    if !tail.starts_with(char::is_whitespace) {
        return None;
    }
    let body = tail.trim();
    if body.is_empty() { None } else { Some(body) }
}

fn option_marker(line: &str) -> Option<(&str, bool)> {
    for prefix in ["[ ]", "[x]", "[X]", "☐", "□", "☑", "- [ ]", "* [ ]"] {
        if let Some(value) = line.strip_prefix(prefix) {
            return Some((value.trim(), true));
        }
    }
    for prefix in ["•", "○", "◯", "●", "▪"] {
        if let Some(value) = line.strip_prefix(prefix) {
            return Some((value.trim(), false));
        }
    }
    let stripped = line.strip_prefix('(').unwrap_or(line);
    let mut chars = stripped.char_indices();
    let (_, first) = chars.next()?;
    let (index, punctuation) = chars.next()?;
    if first.is_ascii_alphabetic() && matches!(punctuation, '.' | ')') {
        let tail = &stripped[index + 1..];
        if tail.starts_with(char::is_whitespace) {
            return Some((tail.trim(), false));
        }
    }
    None
}

fn split_inline_segments(line: &str) -> Vec<String> {
    let trimmed = line.trim();
    if trimmed.starts_with('|') && trimmed.ends_with('|') {
        let cells: Vec<&str> = trimmed
            .trim_matches('|')
            .split('|')
            .map(str::trim)
            .filter(|c| !c.is_empty() && !c.chars().all(|ch| ch == '-' || ch == ':' || ch == ' '))
            .collect();
        if !cells.is_empty() {
            let mut out = Vec::new();
            let mut idx = 0;
            while idx < cells.len() {
                let c = cells[idx];
                let is_num_only = c
                    .trim_start_matches(['Q', 'q'])
                    .trim_end_matches(['.', ')', ':'])
                    .chars()
                    .all(|ch| ch.is_ascii_digit())
                    && !c.is_empty()
                    && c.len() <= 5;
                if is_num_only && idx + 1 < cells.len() {
                    let prefix = if c.ends_with(['.', ')', ':']) {
                        c.to_string()
                    } else {
                        format!("{c}.")
                    };
                    out.extend(split_inline_options(&format!(
                        "{prefix} {}",
                        cells[idx + 1]
                    )));
                    idx += 2;
                } else {
                    out.extend(split_inline_options(c));
                    idx += 1;
                }
            }
            return out;
        }
    }
    split_inline_options(trimmed)
}

fn split_inline_options(line: &str) -> Vec<String> {
    // Split lines containing multiple checkbox markers like `[ ] Yes  [ ] No` or `☐ A  ☐ B`
    let markers = ["[ ] ", "☐ ", "□ ", "○ "];
    for marker in markers {
        let count = line.matches(marker).count();
        if count >= 2 {
            let mut parts = Vec::new();
            if let Some(first_pos) = line.find(marker) {
                let head = line[..first_pos].trim();
                if !head.is_empty() {
                    parts.push(head.trim_end_matches([':', '-']).trim().to_string());
                }
                for seg in line[first_pos..].split(marker) {
                    let s = seg.trim();
                    if !s.is_empty() {
                        parts.push(format!("{marker}{s}"));
                    }
                }
                if !parts.is_empty() {
                    return parts;
                }
            }
        }
    }
    vec![line.to_string()]
}

fn clean_prompt_label(line: &str) -> String {
    let cleaned = line.trim().trim_end_matches(['_', '.', '…']).trim();
    if cleaned.ends_with(':') && cleaned.len() > 2 {
        cleaned.trim_end_matches(':').trim().to_string()
    } else {
        cleaned.to_string()
    }
}

fn is_field_prompt(line: &str) -> bool {
    let t = line.trim();
    if t.len() < 4 || t.len() > 160 {
        return false;
    }
    t.ends_with("____") || (t.ends_with(':') && t.split_whitespace().count() <= 14)
}

fn is_section_heading(line: &str) -> bool {
    let t = line.trim();
    if let Some(rest) = t.strip_prefix("##") {
        return !rest.trim().is_empty();
    }
    let upper = t.to_uppercase();
    (upper.starts_with("SECTION ") || upper.starts_with("PART ") || upper.starts_with("MODULE "))
        && !t.ends_with('?')
        && t.len() <= 120
}

fn infer_open_kind(label: &str) -> &'static str {
    let lower = label.to_lowercase();
    if lower.contains("date of")
        || lower.contains("birth date")
        || lower.contains("dob")
        || lower.contains("dd/mm/yyyy")
        || lower.contains("yyyy-mm-dd")
    {
        return "date";
    }
    if lower.contains("how many")
        || lower.contains("how old")
        || lower.contains("number of")
        || lower.contains("age in")
        || lower.contains("completed years")
        || lower.starts_with("age ")
        || lower == "age"
        || lower.contains("rating")
    {
        return "integer";
    }
    if lower.contains("income")
        || lower.contains("amount")
        || lower.contains("percentage")
        || lower.contains("weight")
        || lower.contains("height")
    {
        return "decimal";
    }
    if label.len() <= 65
        && (lower.contains("name")
            || lower.contains("code")
            || lower.contains("city")
            || lower.contains("district")
            || lower.contains("id")
            || lower.contains("phone"))
    {
        return "text";
    }
    "long_text"
}

pub fn parse_text(text: &str) -> ImportResult {
    let first_line = text
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .unwrap_or("Imported questionnaire")
        .trim_start_matches('#')
        .trim();
    let title: String = if first_line.is_empty() {
        "Imported questionnaire".into()
    } else {
        first_line.chars().take(100).collect()
    };

    let mut result = ImportResult {
        title,
        questions: Vec::new(),
        warnings: vec![
            "Candidate extraction only. Check every question, choice, instruction, consent statement, and source page before publishing.".into(),
            "Required answers, scoring, validated scales, eligibility, and branching are not inferred. All imported questions start optional.".into(),
        ],
    };

    let raw_lines: Vec<&str> = text
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();
    let structured_pos = raw_lines.iter().position(|l| {
        let clean = l.trim_start_matches('#').trim();
        clean.eq_ignore_ascii_case("STRUCTURED QUESTIONNAIRE")
    });
    let start_idx = if let Some(pos) = structured_pos {
        pos + 1
    } else if let Some(sec_pos) = raw_lines.iter().position(|l| is_section_heading(l)) {
        let preamble = raw_lines[..sec_pos].join(" ");
        if preamble.contains("Study Title")
            || preamble.contains("INFORMED CONSENT")
            || preamble.contains("Consent Declaration")
            || preamble.contains("What is this study about")
        {
            sec_pos
        } else {
            0
        }
    } else {
        0
    };

    let mut expanded_lines = Vec::new();
    for raw in &raw_lines[start_idx..] {
        expanded_lines.extend(split_inline_segments(raw));
    }

    let mut unmatched = 0;
    let mut saw_checkbox_for_last = false;
    for line in &expanded_lines {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let clean_md = line.trim_start_matches(['>', '*', '-']).trim();
        let candidate = numbered_question(line).map(clean_prompt_label).or_else(|| {
            if line.ends_with('?') && option_marker(line).is_none() {
                Some(clean_prompt_label(line))
            } else if is_field_prompt(clean_md) && option_marker(line).is_none() {
                Some(clean_prompt_label(clean_md))
            } else {
                None
            }
        });

        if let Some(label) = candidate.filter(|l| !l.is_empty()) {
            if result.questions.len() >= 200 {
                result.warnings.push("Only the first 200 question candidates are shown. Split the source into instruments and import each separately; this is not a complete import.".into());
                break;
            }
            let kind = infer_open_kind(&label).to_string();
            result.questions.push(Question {
                id: format!("q_import_{}", result.questions.len() + 1),
                label,
                kind,
                required: false,
                choices: Vec::new(),
                min: None,
                max: None,
                show_if: None,
            });
            saw_checkbox_for_last = false;
        } else if let Some((option, is_checkbox)) = option_marker(line) {
            if let Some(question) = result.questions.last_mut() {
                if question.kind != "section" && !option.is_empty() && question.choices.len() < 100
                {
                    if is_checkbox {
                        saw_checkbox_for_last = true;
                    }
                    question.choices.push(Choice {
                        code: format!("option_{}", question.choices.len() + 1),
                        label: option.into(),
                    });
                    let lower = question.label.to_lowercase();
                    question.kind = if saw_checkbox_for_last
                        || lower.contains("select all")
                        || lower.contains("multiple answers")
                        || lower.contains("check all")
                        || lower.contains("all that apply")
                    {
                        "multiple"
                    } else {
                        "single"
                    }
                    .into();
                } else {
                    unmatched += 1;
                }
            } else {
                unmatched += 1;
            }
        } else if is_section_heading(line) {
            if result.questions.len() < 200 {
                let heading = line.trim_start_matches('#').trim().to_string();
                result.questions.push(Question {
                    id: format!("q_section_{}", result.questions.len() + 1),
                    label: heading,
                    kind: "section".into(),
                    required: false,
                    choices: Vec::new(),
                    min: None,
                    max: None,
                    show_if: None,
                });
                saw_checkbox_for_last = false;
            }
        } else {
            // Preserve uncertainty instead of silently treating explanatory prose as a question.
            unmatched += 1;
        }
    }

    // Normalize simple Yes/No choices into native boolean questions.
    for q in &mut result.questions {
        if (q.kind == "single" || q.kind == "multiple") && q.choices.len() == 2 {
            let a = q.choices[0].label.trim().to_lowercase();
            let b = q.choices[1].label.trim().to_lowercase();
            if (a == "yes" && b == "no") || (a == "no" && b == "yes") {
                q.kind = "boolean".into();
                q.choices.clear();
            }
        }
    }

    if unmatched > 0 {
        result.warnings.push(format!("{unmatched} non-question lines were not converted. They may include instructions, continuation text, tables, headings, or answer scales. Compare with the original; add missing material manually."));
    }
    if result.questions.is_empty() {
        result.warnings.push("No clearly numbered or question-mark-terminated questions were detected. Paste a single numbered instrument or enter the questions manually.".into());
    }
    result
}

fn run_bounded(
    mut command: Command,
    output: Option<&Path>,
    timeout: Duration,
) -> Result<(), String> {
    let mut child = command
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| {
            "PDF tools are unavailable. Install poppler-utils or use pasted text/manual entry."
                .to_owned()
        })?;
    let started = Instant::now();
    loop {
        if started.elapsed() > timeout
            || output
                .and_then(|p| p.metadata().ok())
                .is_some_and(|m| m.len() > 2_000_000)
        {
            let _ = child.kill();
            let _ = child.wait();
            return Err("Document processing exceeded its time or extracted-text limit. Split the document into smaller instruments.".into());
        }
        match child.try_wait() {
            Ok(Some(status)) if status.success() => return Ok(()),
            Ok(Some(_)) => {
                return Err(
                    "This PDF cannot be read. Check that it is not encrypted or damaged.".into(),
                );
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(20)),
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("PDF processing failed. Use pasted text or manual entry.".into());
            }
        }
    }
}

fn ocr_pdf(input: &Path, workdir: &Path, pages: usize) -> Result<String, String> {
    let page_limit = pages.min(40).to_string();
    let prefix = workdir.join("ocr_page");
    let mut render = Command::new("pdftoppm");
    render
        .args(["-png", "-r", "200", "-f", "1", "-l", &page_limit])
        .arg(input)
        .arg(&prefix);
    run_bounded(render, None, Duration::from_secs(20))?;

    let mut images: Vec<std::path::PathBuf> = std::fs::read_dir(workdir)
        .map_err(|_| "Could not read rendered PDF pages for OCR.".to_owned())?
        .filter_map(|e| e.ok().map(|entry| entry.path()))
        .filter(|p| {
            p.file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.starts_with("ocr_page") && n.ends_with(".png"))
        })
        .collect();
    images.sort();
    if images.is_empty() {
        return Err("No pages could be rendered for OCR.".into());
    }

    let mut combined = String::new();
    for img in images {
        let out = Command::new("tesseract")
            .arg(&img)
            .args(["stdout", "-l", "eng", "--psm", "6"])
            .output()
            .map_err(|_| {
                "No readable embedded text was found and server OCR (tesseract-ocr) is unavailable. Upload the scanned PDF through the browser importer or paste text.".to_owned()
            })?;
        if out.status.success() {
            combined.push_str(&String::from_utf8_lossy(&out.stdout));
            combined.push('\n');
        }
        if combined.len() > 500_000 {
            break;
        }
    }
    if combined.trim().chars().count() < 10 {
        return Err("OCR did not detect readable questionnaire text in this scanned PDF.".into());
    }
    Ok(combined)
}

pub fn extract_pdf(bytes: &[u8]) -> Result<String, String> {
    if bytes.len() > 8 * 1024 * 1024 {
        return Err("PDFs are limited to 8 MiB. Split larger documents into instruments.".into());
    }
    if !bytes.starts_with(b"%PDF-") {
        return Err("The uploaded file is not a supported PDF.".into());
    }
    let directory =
        tempfile::tempdir().map_err(|_| "Temporary document storage is unavailable.".to_owned())?;
    let input = directory.path().join("source.pdf");
    let output = directory.path().join("extracted.txt");
    std::fs::File::create(&input)
        .and_then(|mut f| f.write_all(bytes))
        .map_err(|_| "Could not stage document for extraction.".to_owned())?;
    let mut command = Command::new("pdftotext");
    // An explicit page range bounds processing. pdfinfo below refuses longer documents
    // instead of allowing this range to silently truncate the research instrument.
    command
        .args(["-layout", "-enc", "UTF-8", "-f", "1", "-l", "100"])
        .arg(&input)
        .arg(&output);
    run_bounded(command, Some(&output), Duration::from_secs(12))?;
    let page_count = std::fs::read(&output)
        .map_err(|_| "PDF extraction produced no output.".to_owned())?
        .iter()
        .filter(|b| **b == 12)
        .count();
    let info_path = directory.path().join("metadata.txt");
    let info_file = std::fs::File::create(&info_path)
        .map_err(|_| "Temporary PDF metadata storage failed.".to_owned())?;
    let mut info = Command::new("pdfinfo");
    info.arg(&input);
    let mut child = info
        .stdout(Stdio::from(info_file))
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| "pdfinfo is required with pdftotext (poppler-utils).".to_owned())?;
    let started = Instant::now();
    loop {
        if started.elapsed() > Duration::from_secs(5) {
            let _ = child.kill();
            let _ = child.wait();
            return Err("PDF metadata inspection timed out.".into());
        }
        match child.try_wait() {
            Ok(Some(status)) if status.success() => break,
            Ok(Some(_)) => return Err("Could not verify the PDF page count.".into()),
            Ok(None) => std::thread::sleep(Duration::from_millis(20)),
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("PDF metadata inspection failed.".into());
            }
        }
    }
    let info_text = std::fs::read_to_string(&info_path)
        .map_err(|_| "Could not read PDF metadata.".to_owned())?;
    let pages = info_text
        .lines()
        .find_map(|l| {
            l.strip_prefix("Pages:")
                .and_then(|v| v.trim().parse::<usize>().ok())
        })
        .ok_or("Could not verify the PDF page count.")?;
    if pages > 100 || page_count > 100 {
        return Err(
            "PDFs are limited to 100 pages. Split this document into individual instruments."
                .into(),
        );
    }
    let text = std::fs::read_to_string(output)
        .map_err(|_| "Could not read extracted PDF text.".to_owned())?;
    if text.len() > 1_000_000 {
        return Err("Extracted text exceeds the import limit. Split the document.".into());
    }
    if text.trim().chars().count() < 10 {
        return ocr_pdf(&input, directory.path(), pages);
    }
    Ok(text)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn import_preserves_candidates_and_makes_no_approval_decisions() {
        let result = parse_text(
            "Travel study\n1. Where do you live?\na) Delhi\nb) Aizawl\n2. Select all barriers\n[ ] Cost\n[ ] No help\nInstructions still need checking",
        );
        assert_eq!(result.questions.len(), 2);
        assert_eq!(result.questions[0].choices[1].label, "Aizawl");
        assert_eq!(result.questions[1].kind, "multiple");
        assert!(
            result
                .questions
                .iter()
                .all(|q| !q.required && q.show_if.is_none())
        );
        assert!(
            result
                .warnings
                .iter()
                .any(|w| w.contains("non-question lines"))
        );
    }
    #[test]
    fn arbitrary_prose_is_not_silently_published_as_questions() {
        let result = parse_text("A review memorandum and explanatory table");
        assert!(result.questions.is_empty());
        assert!(result.warnings.iter().any(|w| w.contains("No clearly")));
        assert!(extract_pdf(b"not a pdf").is_err());
    }
    #[test]
    fn capped_import_is_visibly_incomplete() {
        let text = (1..=210)
            .map(|i| format!("{i}. A question?\n"))
            .collect::<String>();
        let result = parse_text(&text);
        assert_eq!(result.questions.len(), 200);
        assert!(
            result
                .warnings
                .iter()
                .any(|w| w.contains("not a complete import"))
        );
    }
    #[test]
    fn handles_blocky_tables_sections_and_inline_options() {
        let doc = "## SECTION 1: Demographics\n| Q1 | Respondent age in years: ____ |\n2. Do you consent? [ ] Yes [ ] No\n3. Which modes do you use? [ ] Bus [ ] Metro";
        let result = parse_text(doc);
        assert!(result.questions.iter().any(|q| q.kind == "section"));
        assert!(result.questions.iter().any(|q| q.kind == "boolean"));
        assert!(
            result
                .questions
                .iter()
                .any(|q| q.kind == "multiple" && q.choices.len() == 2)
        );
    }
}
