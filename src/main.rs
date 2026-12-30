#![forbid(unsafe_code)]

use opencode_sloppy::{plan, LspAnswer, PlanResponse, Record, Reference};
use std::io::{self, BufRead, Write};

const PROTOCOL: &str = "v1";
type Result<T> = std::result::Result<T, String>;

fn main() {
    let stdin = io::stdin();
    let mut service = Service;
    for line in stdin.lock().lines() {
        let line = match line {
            Ok(line) => line,
            Err(error) => {
                eprintln!("Sloppy sidecar stdin error: {error}");
                break;
            }
        };
        let (response, stop) = service.handle(&line);
        println!("{response}");
        if let Err(error) = io::stdout().flush() {
            eprintln!("Sloppy sidecar stdout error: {error}");
            break;
        }
        if stop {
            break;
        }
    }
}

struct Service;

impl Service {
    fn handle(&mut self, line: &str) -> (String, bool) {
        let parts: Vec<&str> = line.trim_end_matches('\r').split('\t').collect();
        let stop = parts.get(1).copied() == Some("shutdown");
        let response = match self.dispatch(&parts) {
            Ok(response) => response,
            Err(error) => response_error(&error),
        };
        (response, stop)
    }

    fn dispatch(&mut self, parts: &[&str]) -> Result<String> {
        if parts.first().copied() != Some(PROTOCOL) {
            return Err("Unsupported Sloppy sidecar protocol".to_string());
        }
        match parts.get(1).copied() {
            Some("ping") => {
                expect_len(parts, 2)?;
                Ok(response_ok("ping", &[]))
            }
            Some("plan") => self.plan(parts),
            Some("shutdown") => {
                expect_len(parts, 2)?;
                Ok(response_ok("shutdown", &[]))
            }
            Some(command) => Err(format!("Unknown Sloppy sidecar command: {command}")),
            None => Err("Missing Sloppy sidecar command".to_string()),
        }
    }

    fn plan(&self, parts: &[&str]) -> Result<String> {
        expect_len(parts, 6)?;
        let text = decode_text(parts[2], "patch text")?;
        let records = decode_records(parts[4])?;
        let answers = decode_answers(parts[5])?;
        match plan(&text, &records, &answers)? {
            PlanResponse::NeedLsp { path, line, column } => Ok(format!(
                "{PROTOCOL}\tneed-lsp\tplan\t{}\t{line}\t{column}",
                base64_encode(path.as_bytes())
            )),
            PlanResponse::Done(changes) => {
                let mut fields = Vec::with_capacity(changes.len() * 3);
                for change in changes {
                    fields.push(base64_encode(change.path.as_bytes()));
                    fields.push(base64_encode(change.before.as_bytes()));
                    fields.push(base64_encode(change.after.as_bytes()));
                }
                Ok(response_ok("plan", &fields))
            }
        }
    }
}

fn expect_len(parts: &[&str], expected: usize) -> Result<()> {
    if parts.len() == expected {
        Ok(())
    } else {
        Err("Invalid Sloppy sidecar request fields".to_string())
    }
}

fn decode_records(field: &str) -> Result<Vec<Record>> {
    let text = decode_text(field, "file records")?;
    let mut result = Vec::new();
    for line in text.lines() {
        let parts = line.split('\t').collect::<Vec<_>>();
        if parts.len() != 5 {
            return Err("Invalid Sloppy file record".to_string());
        }
        let path = decode_text(parts[0], "file path")?;
        let current = decode_text(parts[1], "current source")?;
        let base = decode_text(parts[2], "base source")?;
        let seen_start = if parts[3].is_empty() {
            None
        } else {
            Some(
                parts[3]
                    .parse()
                    .map_err(|_| "Invalid seen range".to_string())?,
            )
        };
        let seen_end = if parts[4].is_empty() {
            None
        } else {
            Some(
                parts[4]
                    .parse()
                    .map_err(|_| "Invalid seen range".to_string())?,
            )
        };
        result.push(Record {
            path,
            current,
            base,
            seen_start,
            seen_end,
        });
    }
    Ok(result)
}

fn decode_answers(field: &str) -> Result<Vec<LspAnswer>> {
    let text = decode_text(field, "LSP answers")?;
    if text.is_empty() {
        return Ok(Vec::new());
    }
    let mut result = Vec::new();
    for line in text.lines() {
        let parts = line.split('\t').collect::<Vec<_>>();
        if parts.len() != 4 {
            return Err("Invalid LSP answer".to_string());
        }
        let path = decode_text(parts[0], "LSP path")?;
        let line_number = parts[1]
            .parse()
            .map_err(|_| "Invalid LSP line".to_string())?;
        let column = parts[2]
            .parse()
            .map_err(|_| "Invalid LSP column".to_string())?;
        let reference_text = decode_text(parts[3], "LSP references")?;
        let mut references = Vec::new();
        for reference in reference_text.lines() {
            let fields = reference.split('\t').collect::<Vec<_>>();
            if fields.len() != 5 {
                return Err("Invalid LSP reference".to_string());
            }
            references.push(Reference {
                uri: decode_text(fields[0], "LSP URI")?,
                start_line: fields[1]
                    .parse()
                    .map_err(|_| "Invalid LSP range".to_string())?,
                start_character: fields[2]
                    .parse()
                    .map_err(|_| "Invalid LSP range".to_string())?,
                end_line: fields[3]
                    .parse()
                    .map_err(|_| "Invalid LSP range".to_string())?,
                end_character: fields[4]
                    .parse()
                    .map_err(|_| "Invalid LSP range".to_string())?,
            });
        }
        result.push(LspAnswer {
            path,
            line: line_number,
            column,
            references,
        });
    }
    Ok(result)
}

fn response_ok(command: &str, fields: &[String]) -> String {
    let mut response = format!("{PROTOCOL}\tok\t{command}");
    for field in fields {
        response.push('\t');
        response.push_str(field);
    }
    response
}

fn response_error(error: &str) -> String {
    format!("{PROTOCOL}\terror\t{}", base64_encode(error.as_bytes()))
}

fn decode_text(field: &str, label: &str) -> Result<String> {
    let bytes = base64_decode(field).map_err(|error| format!("Invalid {label}: {error}"))?;
    String::from_utf8(bytes).map_err(|_| format!("{label} must be UTF-8"))
}

fn base64_encode(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut output = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let first = chunk[0];
        let second = chunk.get(1).copied();
        let third = chunk.get(2).copied();
        output.push(ALPHABET[(first >> 2) as usize] as char);
        output
            .push(ALPHABET[(((first & 0x03) << 4) | (second.unwrap_or(0) >> 4)) as usize] as char);
        output.push(second.map_or('=', |value| {
            ALPHABET[(((value & 0x0f) << 2) | (third.unwrap_or(0) >> 6)) as usize] as char
        }));
        output.push(third.map_or('=', |value| ALPHABET[(value & 0x3f) as usize] as char));
    }
    output
}

fn base64_decode(value: &str) -> Result<Vec<u8>> {
    if value.is_empty() {
        return Ok(Vec::new());
    }
    let bytes = value.as_bytes();
    if bytes.len() % 4 != 0 {
        return Err("invalid base64 length".to_string());
    }
    let mut output = Vec::with_capacity(bytes.len() / 4 * 3);
    for chunk in bytes.chunks(4) {
        let a = base64_value(chunk[0]).ok_or_else(|| "invalid base64 character".to_string())?;
        let b = base64_value(chunk[1]).ok_or_else(|| "invalid base64 character".to_string())?;
        let c = if chunk[2] == b'=' {
            0
        } else {
            base64_value(chunk[2]).ok_or_else(|| "invalid base64 character".to_string())?
        };
        let d = if chunk[3] == b'=' {
            0
        } else {
            base64_value(chunk[3]).ok_or_else(|| "invalid base64 character".to_string())?
        };
        output.push((a << 2) | (b >> 4));
        if chunk[2] != b'=' {
            output.push((b << 4) | (c >> 2));
        }
        if chunk[3] != b'=' {
            output.push((c << 6) | d);
        }
    }
    Ok(output)
}

fn base64_value(value: u8) -> Option<u8> {
    match value {
        b'A'..=b'Z' => Some(value - b'A'),
        b'a'..=b'z' => Some(value - b'a' + 26),
        b'0'..=b'9' => Some(value - b'0' + 52),
        b'+' => Some(62),
        b'/' => Some(63),
        _ => None,
    }
}
