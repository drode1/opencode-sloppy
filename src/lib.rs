#![forbid(unsafe_code)]

#[derive(Clone, Debug)]
pub struct Record {
    pub path: String,
    pub current: String,
    pub base: String,
    pub seen_start: Option<usize>,
    pub seen_end: Option<usize>,
}

#[derive(Clone, Debug)]
pub struct Reference {
    pub uri: String,
    pub start_line: usize,
    pub start_character: usize,
    pub end_line: usize,
    pub end_character: usize,
}

#[derive(Clone, Debug)]
pub struct LspAnswer {
    pub path: String,
    pub line: usize,
    pub column: usize,
    pub references: Vec<Reference>,
}

#[derive(Clone, Debug)]
pub struct Change {
    pub path: String,
    pub before: String,
    pub after: String,
}

#[derive(Clone, Debug)]
pub enum PlanResponse {
    NeedLsp {
        path: String,
        line: usize,
        column: usize,
    },
    Done(Vec<Change>),
}

#[derive(Clone, Debug)]
struct Span {
    start: usize,
    end: usize,
    value: String,
}

#[derive(Clone, Debug)]
struct Source {
    path: String,
    before: String,
    base: String,
    crlf: bool,
    seen_start: Option<usize>,
    seen_end: Option<usize>,
}

#[derive(Clone, Debug)]
struct Operation {
    text: String,
    followed: bool,
}

pub fn plan(text: &str, records: &[Record], answers: &[LspAnswer]) -> Result<PlanResponse, String> {
    let input = text.replace("\r\n", "\n");
    if !input.starts_with("@@:open ")
        || input.contains('\r')
        || input.contains('\0')
        || input.len() > 4_194_304
    {
        return Err("Expected @@:open path".to_string());
    }

    let sections = split_sections(&strip_patch_trailer(&input));
    if sections.len() > 64 {
        return Err("Expected 1-64 files".to_string());
    }

    let mut files = Vec::with_capacity(sections.len());
    let mut budget: isize = 16_777_216;
    let mut work: isize = 67_108_864;
    let mut count = 0usize;

    for section in sections {
        let newline = section
            .find('\n')
            .ok_or_else(|| "Expected @@:find or @@:symbol".to_string())?;
        let path = section[7..newline].trim();
        let raw = &section[newline + 1..];
        if path.is_empty() || !starts_with_operation(raw) {
            return Err("Expected @@:find or @@:symbol".to_string());
        }
        let record = records
            .iter()
            .find(|row| row.path == path)
            .ok_or_else(|| format!("Read failed: {path}"))?;
        let source = Source {
            path: path.to_string(),
            before: normalize_source(&record.current),
            base: normalize_source(&record.base),
            crlf: record.current.contains("\r\n"),
            seen_start: record.seen_start,
            seen_end: record.seen_end,
        };
        if source.base.contains('\0') || source.before.contains('\0') {
            return Err(format!("Binary file: {path}"));
        }
        if source.base.len() > 4_194_304 || source.before.len() > 4_194_304 {
            return Err("File exceeds Sloppy limit".to_string());
        }

        let expanded = expand_insertion(&expand_renames(raw, &source.base)?, &source.base)?;
        if raw.starts_with("@@:repn\n") && !fully_seen(&source) {
            return Err("Read the whole file before using short @@:repn.".to_string());
        }

        let operations = split_operations(&expanded);
        count += operations.len();
        if count > 128 || work < operations.len() as isize * source.base.len() as isize {
            return Err("Split this batch".to_string());
        }
        work -= operations.len() as isize * source.base.len() as isize;

        let mut changes = Vec::new();
        let mut anchors = Vec::<(usize, usize)>::new();
        for operation in operations {
            if operation.text.starts_with("@@:symbol ") {
                if source.base != source.before {
                    return Err("Read again and submit one symbol operation".to_string());
                }
                let result = structural(&source, &operation.text, answers)?;
                if let Some((line, column)) = result.1 {
                    return Ok(PlanResponse::NeedLsp {
                        path: source.path.clone(),
                        line,
                        column,
                    });
                }
                changes.push(span(&source.base, &result.0));
                continue;
            }

            let (first, last, header_end) = parse_find(&operation.text)?;
            let rest = operation.text[header_end..].to_string();
            let (needle_raw, directive, directive_end) = parse_directive(&rest)?;
            let needle = decode_anchor(needle_raw);
            if needle.is_empty() {
                return Err("Empty anchor; no files written".to_string());
            }
            if let Some(first) = first {
                if !fully_seen_range(&source, first, last.unwrap()) {
                    return Err(
                        "Read the requested line range before using coordinates.".to_string()
                    );
                }
            }

            let mut start = 0usize;
            let mut end = source.base.len();
            if let Some(first) = first {
                let lines = source.base.split('\n').collect::<Vec<_>>();
                let last = last.unwrap();
                if last < first || last > lines.len() {
                    return Err("Invalid line range".to_string());
                }
                start = line_offset(&lines, first - 1);
                end = line_offset(&lines, last);
                if !source.base[start..end].contains(&needle) {
                    return Err("Coordinate mismatch. Read again.".to_string());
                }
            }

            let target = &source.base[start..end];
            if source.base != source.before
                && (needle.contains('…')
                    || directive == "repn"
                    || !target.contains(&needle)
                    || count_occurrences(target, &needle) != 1
                    || !source.before.contains(&needle)
                    || count_occurrences(&source.before, &needle) != 1)
            {
                return Err("File changed. Read again before using this anchor.".to_string());
            }

            if operations_len(&expanded) > 1 {
                let at = unique_match(target, &needle).unwrap_or(0);
                let left = start + at;
                let right = if needle.is_empty() {
                    left
                } else {
                    left + needle.len()
                };
                if anchors.iter().any(|(a, b)| left < *b && right > *a) {
                    return Err(
                        "Overlapping or uncertain operations. Add line ranges or split this batch."
                            .to_string(),
                    );
                }
                anchors.push((left, right));
            }

            let replacement_raw = &rest[directive_end..];
            validate_replacement(replacement_raw)?;
            if directive == "repn" && replacement_raw.lines().count() >= 2 {
                let mut names = replacement_raw.lines();
                let first = names.next().unwrap_or("");
                let second = names.next().unwrap_or("");
                if valid_identifier(first)
                    && valid_identifier(second)
                    && needle != first
                    && needle.contains(first)
                {
                    return Err(format!(
                        "Ambiguous @@:repn; no files written. For a rename use:\n@@:find\n{first}\n@@:repn\n{second}"
                    ));
                }
            }
            let replacement = replacement_raw.to_string();
            let after = apply_one(target, &needle, directive, &replacement, operation.followed)
                .map_err(|error| {
                    if error == "Anchor not found"
                        && needle.contains('\n')
                        && !repeated_source(&source.before)
                    {
                        return format!(
                            "Anchor not found\n@@:open {}\n@@:find\n{}@@:{}\n{}",
                            source.path, source.before, directive, replacement_raw
                        );
                    }
                    if matches!(error.as_str(), "Anchor not found" | "Anchor is ambiguous")
                        && !needle.trim().is_empty()
                        && !needle.contains('\n')
                        && directive != "repn"
                    {
                        let alternatives = source
                            .base
                            .split('\n')
                            .enumerate()
                            .filter(|(_, line)| line.contains(&needle))
                            .take(4)
                            .map(|(line, _)| format!("@@:find {}", line + 1))
                            .collect::<Vec<_>>();
                        if alternatives.len() > 1 {
                            return format!(
                                "{error}\nRetry with {}.\n@@:open {}",
                                alternatives.join(" or "),
                                source.path
                            );
                        }
                    }
                    error
                })?;
            let changed = span(target, &after);
            changes.push(Span {
                start: changed.start + start,
                end: changed.end + start,
                value: changed.value,
            });
        }

        let after = if source.base == source.before {
            merge(&source.base, changes)?
        } else {
            rebase(&source.base, &source.before, changes)?
        };
        if source.before == after || after.len() > 4_194_304 {
            return Err("No change or batch too large".to_string());
        }
        budget -= (source.before.len() + after.len()) as isize;
        if budget < 0 {
            return Err("No change or batch too large".to_string());
        }
        if parsed_code(&source.before) && !parsed_code(&after) {
            return Err(format!("Syntax regression: {}", source.path));
        }
        files.push(Change {
            path: source.path,
            before: restore_eol(&source.before, source.crlf),
            after: restore_eol(&after, source.crlf),
        });
    }
    Ok(PlanResponse::Done(files))
}

fn normalize_source(value: &str) -> String {
    value.replace("\r\n", "\n")
}

fn restore_eol(value: &str, crlf: bool) -> String {
    if crlf {
        value.replace('\n', "\r\n")
    } else {
        value.to_string()
    }
}

fn split_sections(input: &str) -> Vec<String> {
    let mut sections = Vec::new();
    let mut start = 0usize;
    let mut position = 0usize;
    while let Some(found) = input[position..].find("\n@@:open ") {
        let at = position + found;
        sections.push(input[start..at].to_string());
        start = at + 1;
        position = start;
    }
    sections.push(input[start..].to_string());
    sections
}

fn starts_with_operation(raw: &str) -> bool {
    ["@@:find", "@@:symbol", "@@:before", "@@:after", "@@:repn"]
        .iter()
        .any(|prefix| {
            raw.starts_with(prefix)
                && raw
                    .as_bytes()
                    .get(prefix.len())
                    .is_some_and(|byte| *byte == b' ' || *byte == b'\n')
        })
}

fn strip_patch_trailer(input: &str) -> String {
    let rows = input.split_inclusive('\n').collect::<Vec<_>>();
    let mut end = rows.len();
    while end > 0 {
        let row = rows[end - 1].trim_end_matches('\n').trim();
        if is_patch_closer(row) {
            return rows[..end - 1].concat();
        }
        if !row.is_empty() && !row.starts_with("```") && !row.starts_with("~~~") {
            break;
        }
        end -= 1;
    }
    input.to_string()
}

fn is_patch_closer(row: &str) -> bool {
    let trimmed = row.trim();
    let Some(rest) = trimmed.strip_prefix("***") else {
        return false;
    };
    let mut words = rest.split_whitespace();
    words
        .next()
        .is_some_and(|word| word.eq_ignore_ascii_case("end"))
        && words
            .next()
            .is_some_and(|word| word.eq_ignore_ascii_case("patch"))
}

fn decode_anchor(value: &str) -> String {
    decode_literal(value)
}

fn decode_literal(value: &str) -> String {
    let mut output = String::with_capacity(value.len());
    for line in value.split_inclusive('\n') {
        let mut row = line;
        if row.starts_with('\\') {
            let rest = &row[1..];
            if rest.starts_with("@@:")
                || rest.starts_with("\\@@:")
                || rest.starts_with("*** End Patch")
            {
                row = rest;
            }
        }
        output.push_str(&row.replace("@@\u{200b}", "@@"));
    }
    output
}

fn split_operations(body: &str) -> Vec<Operation> {
    let mut positions = Vec::new();
    let mut cursor = 0usize;
    while cursor < body.len() {
        let next_find = body[cursor..].find("\n@@:find").map(|at| cursor + at);
        let next_symbol = body[cursor..].find("\n@@:symbol").map(|at| cursor + at);
        let next = match (next_find, next_symbol) {
            (Some(a), Some(b)) => a.min(b),
            (Some(a), None) => a,
            (None, Some(b)) => b,
            (None, None) => break,
        };
        positions.push(next);
        cursor = next + 1;
    }
    let mut result = Vec::new();
    let mut start = 0usize;
    for at in positions {
        result.push(Operation {
            text: body[start..at].to_string(),
            followed: true,
        });
        start = at + 1;
    }
    result.push(Operation {
        text: body[start..].to_string(),
        followed: false,
    });
    result
}

fn operations_len(body: &str) -> usize {
    let mut count = 1usize;
    let mut cursor = 0usize;
    while cursor < body.len() {
        let find = body[cursor..].find("\n@@:find").map(|at| cursor + at);
        let symbol = body[cursor..].find("\n@@:symbol").map(|at| cursor + at);
        let Some(at) = (match (find, symbol) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (Some(a), None) => Some(a),
            (None, Some(b)) => Some(b),
            (None, None) => None,
        }) else {
            break;
        };
        count += 1;
        cursor = at + 1;
    }
    count
}

fn parse_find(op: &str) -> Result<(Option<usize>, Option<usize>, usize), String> {
    let newline = op
        .find('\n')
        .ok_or_else(|| "Expected one replacement per @@:find; no files written".to_string())?;
    let header = &op[..newline];
    let suffix = header
        .strip_prefix("@@:find")
        .ok_or("Expected one replacement per @@:find; no files written")?
        .trim();
    if suffix.is_empty() {
        return Ok((None, None, newline + 1));
    }
    let (first, last) = if let Some((a, b)) = suffix.split_once('-') {
        (parse_line(a)?, parse_line(b)?)
    } else {
        let line = parse_line(suffix)?;
        (line, line)
    };
    Ok((Some(first), Some(last), newline + 1))
}

fn parse_line(value: &str) -> Result<usize, String> {
    if value.is_empty() || !value.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err("Invalid line range".to_string());
    }
    let line = value
        .parse::<usize>()
        .map_err(|_| "Invalid line range".to_string())?;
    if line == 0 {
        Err("Invalid line range".to_string())
    } else {
        Ok(line)
    }
}

fn parse_directive(rest: &str) -> Result<(&str, &'static str, usize), String> {
    let mut offset = 0usize;
    for line in rest.split_inclusive('\n') {
        let line_without_newline = line.strip_suffix('\n').unwrap_or(line);
        let directive = match line_without_newline {
            "@@:rep" => Some("rep"),
            "@@:repn" => Some("repn"),
            "@@:before" => Some("before"),
            "@@:after" => Some("after"),
            _ => None,
        };
        if let Some(directive) = directive {
            let needle = rest[..offset].strip_suffix('\n').unwrap_or(&rest[..offset]);
            return Ok((needle, directive, offset + line.len()));
        }
        offset += line.len();
    }
    Err("Expected one replacement per @@:find; no files written".to_string())
}

fn expand_renames(raw: &str, source: &str) -> Result<String, String> {
    if !raw.starts_with("@@:repn\n") {
        return Ok(raw.to_string());
    }
    let mut body = raw["@@:repn\n".len()..].to_string();
    if body.ends_with('\n') {
        body.pop();
    }
    let pairs = body.split("\n@@:repn\n").collect::<Vec<_>>();
    if pairs.len() > 128 || pairs.len() as u64 * source.len() as u64 > 67_108_864 {
        return Err("Split this batch".to_string());
    }
    let mut used = Vec::<String>::new();
    let mut result = Vec::new();
    for pair in pairs {
        let mut names = pair.split('\n');
        let from = names.next().unwrap_or("");
        let to = names.next().unwrap_or("");
        if names.next().is_some() || !valid_identifier(from) || !valid_identifier(to) {
            return Err("Expected @@:find followed by @@:repn".to_string());
        }
        if from.len() > 256
            || to.len() > 256
            || from == to
            || used.iter().any(|value| value == from || value == to)
            || !contains_identifier(source, from)
            || contains_identifier(source, to)
        {
            return Err("Ambiguous short rename. Use explicit @@:find and @@:repn.".to_string());
        }
        used.push(from.to_string());
        used.push(to.to_string());
        result.push(format!("@@:find\n{from}\n@@:repn\n{to}"));
    }
    Ok(result.join("\n"))
}

fn expand_insertion(raw: &str, source: &str) -> Result<String, String> {
    let (direction, anchor, value) = if let Some(rest) = raw.strip_prefix("@@:before ") {
        split_insertion(rest, "before")?
    } else if let Some(rest) = raw.strip_prefix("@@:after ") {
        split_insertion(rest, "after")?
    } else if let Some(rest) = raw.strip_prefix("@@:before\n") {
        split_insertion(rest, "before")?
    } else if let Some(rest) = raw.strip_prefix("@@:after\n") {
        split_insertion(rest, "after")?
    } else if let Some(rest) = raw.strip_prefix("@@:find ") {
        if let Some((anchor, value)) = rest.split_once("\n@@:before\n") {
            ("before", anchor, value)
        } else if let Some((anchor, value)) = rest.split_once("\n@@:after\n") {
            ("after", anchor, value)
        } else {
            return Ok(raw.to_string());
        }
    } else {
        return Ok(raw.to_string());
    };
    if anchor.trim().len() < 3
        || anchor
            .trim()
            .chars()
            .all(|ch| ch.is_ascii_digit() || ch == '-')
        || value.lines().any(|line| line.starts_with("@@:"))
        || anchor.contains('\\')
        || anchor.contains('…')
    {
        return Ok(raw.to_string());
    }
    let wanted = anchor.trim_start();
    let hits = source
        .split('\n')
        .filter(|line| line.trim_start().starts_with(wanted))
        .collect::<Vec<_>>();
    if hits.len() != 1 {
        return Ok(raw.to_string());
    }
    let tail = hits[0].trim_start()[wanted.len()..].trim_start();
    if tail.chars().next().is_some_and(is_identifier_start)
        && is_identifier_end(anchor.chars().last())
    {
        return Ok(raw.to_string());
    }
    let hit = hits[0];
    Ok(format!("@@:find\n{hit}\n@@:{direction}\n{value}"))
}

fn split_insertion<'a>(
    rest: &'a str,
    direction: &'static str,
) -> Result<(&'static str, &'a str, &'a str), String> {
    let (anchor, value) = rest
        .split_once('\n')
        .ok_or_else(|| "Expected insertion anchor".to_string())?;
    Ok((direction, anchor, value))
}

fn valid_identifier(value: &str) -> bool {
    let mut chars = value.chars();
    chars.next().is_some_and(is_identifier_start) && chars.all(is_identifier_continue)
}

fn is_identifier_start(value: char) -> bool {
    value == '_' || value.is_ascii_alphabetic()
}

fn is_identifier_end(value: Option<char>) -> bool {
    value.is_some_and(is_identifier_continue)
}

fn is_identifier_continue(value: char) -> bool {
    is_identifier_start(value) || value.is_ascii_digit()
}

fn contains_identifier(source: &str, needle: &str) -> bool {
    source.match_indices(needle).any(|(at, _)| {
        let before = source[..at].chars().next_back();
        let after = source[at + needle.len()..].chars().next();
        !before.is_some_and(is_identifier_continue) && !after.is_some_and(is_identifier_continue)
    })
}

fn count_occurrences(source: &str, needle: &str) -> usize {
    if needle.is_empty() {
        0
    } else {
        source.match_indices(needle).count()
    }
}

fn unique_match(source: &str, needle: &str) -> Option<usize> {
    if !needle.contains('\n') {
        let whole = source
            .split('\n')
            .enumerate()
            .filter(|(_, line)| *line == needle)
            .collect::<Vec<_>>();
        if whole.len() == 1 {
            return Some(line_offset(
                &source.split('\n').collect::<Vec<_>>(),
                whole[0].0,
            ));
        }
    }
    if count_occurrences(source, needle) == 1 {
        source.find(needle)
    } else {
        None
    }
}

fn apply_one(
    target: &str,
    needle: &str,
    directive: &str,
    replacement: &str,
    followed: bool,
) -> Result<String, String> {
    let preserve_blank =
        !followed && replacement.ends_with("\n\n") && replacement.trim_end_matches('\n') == needle;
    let mut value = decode_literal(replacement);
    if preserve_blank || followed {
        while value.ends_with("\n\n") {
            value.pop();
        }
    } else {
        while value.ends_with('\n') {
            value.pop();
        }
    }

    if needle.contains('…') {
        if let Some(replaced) = ellipsis_replace(target, needle, &value) {
            return Ok(replaced);
        }
        return Err("Anchor not found".to_string());
    }
    if directive == "repn" {
        return replace_all(target, needle, &value);
    }
    if let Some(repaired) = recover_indent(target, needle, directive, &value) {
        return Ok(repaired);
    }

    let at = unique_match(target, needle).ok_or_else(|| {
        if target.contains(needle) {
            "Anchor is ambiguous".to_string()
        } else {
            "Anchor not found".to_string()
        }
    })?;
    match directive {
        "rep" if value.is_empty() && is_whole_line(target, at, needle.len()) => {
            delete_match(target, at, needle.len())
        }
        "rep" => Ok(format!(
            "{}{}{}",
            &target[..at],
            value,
            &target[at + needle.len()..]
        )),
        "before" => insert_at_line(target, at, &value, false),
        "after" => insert_at_line(target, at, &value, true),
        _ => Err("Expected one replacement per @@:find; no files written".to_string()),
    }
}

fn validate_replacement(value: &str) -> Result<(), String> {
    for line in value.lines() {
        if line.starts_with("@@:") {
            return Err("Expected one replacement per @@:find; no files written".to_string());
        }
    }
    Ok(())
}

fn is_whole_line(target: &str, at: usize, length: usize) -> bool {
    (at == 0 || target.as_bytes().get(at - 1) == Some(&b'\n'))
        && (at + length == target.len() || target.as_bytes().get(at + length) == Some(&b'\n'))
}

fn delete_match(target: &str, at: usize, length: usize) -> Result<String, String> {
    let mut start = at;
    let mut end = at + length;
    if end < target.len() && target.as_bytes().get(end) == Some(&b'\n') {
        end += 1;
    } else if start > 0 && target.as_bytes().get(start - 1) == Some(&b'\n') {
        start -= 1;
    }
    Ok(format!("{}{}", &target[..start], &target[end..]))
}

fn ellipsis_replace(target: &str, needle: &str, replacement: &str) -> Option<String> {
    let (before, after) = needle.split_once('…')?;
    let (new_before, new_after) = replacement.split_once('…')?;
    if before.is_empty() || after.is_empty() {
        return None;
    }
    let mut candidates = Vec::new();
    for (start, _) in target.match_indices(before) {
        let from = start + before.len();
        if let Some(relative) = target[from..].find(after) {
            candidates.push((start, from + relative));
        }
    }
    if candidates.len() != 1 {
        return None;
    }
    let (start, end) = candidates[0];
    let captured = &target[start + before.len()..end];
    Some(format!(
        "{}{}{}{}{}",
        &target[..start],
        new_before,
        captured,
        new_after,
        &target[end + after.len()..]
    ))
}

fn recover_indent(
    target: &str,
    needle: &str,
    directive: &str,
    replacement: &str,
) -> Option<String> {
    if directive != "rep" || !needle.contains('\n') || needle.contains('\\') || needle.contains('…')
    {
        return None;
    }
    let target_lines = target.split('\n').collect::<Vec<_>>();
    let seek = needle.split('\n').collect::<Vec<_>>();
    if seek.len() > 64
        || seek.iter().any(|line| line.trim().is_empty())
        || replacement.trim().is_empty()
    {
        return None;
    }
    let original_indent = indent(seek[0]);
    if seek.iter().any(|line| !line.starts_with(original_indent)) {
        return None;
    }
    let insert = replacement.split('\n').collect::<Vec<_>>();
    if insert
        .iter()
        .any(|line| !line.is_empty() && !line.starts_with(original_indent))
    {
        return None;
    }
    let mut found = None;
    for start in 0..=target_lines.len().saturating_sub(seek.len()) {
        if !seek
            .iter()
            .enumerate()
            .all(|(index, value)| target_lines[start + index].trim_start() == value.trim_start())
        {
            continue;
        }
        if found.is_some() {
            return None;
        }
        found = Some(start);
    }
    let start = found?;
    let actual_indent = indent(target_lines[start]);
    if target_lines[start..start + seek.len()]
        .iter()
        .any(|line| !line.starts_with(actual_indent))
    {
        return None;
    }
    if !seek.iter().enumerate().all(|(index, value)| {
        target_lines[start + index][actual_indent.len()..] == value[original_indent.len()..]
    }) {
        return None;
    }
    let mut output = target_lines[..start].join("\n");
    let inserted = insert
        .iter()
        .map(|line| {
            if line.is_empty() {
                String::new()
            } else {
                format!("{actual_indent}{}", &line[original_indent.len()..])
            }
        })
        .collect::<Vec<_>>()
        .join("\n");
    if !output.is_empty() {
        output.push('\n');
    }
    output.push_str(&inserted);
    if start + seek.len() < target_lines.len() {
        output.push('\n');
        output.push_str(&target_lines[start + seek.len()..].join("\n"));
    }
    Some(output)
}

fn indent(value: &str) -> &str {
    &value[..value.len() - value.trim_start().len()]
}

fn replace_all(source: &str, needle: &str, replacement: &str) -> Result<String, String> {
    if valid_identifier(needle) {
        let mut output = String::with_capacity(source.len());
        let mut cursor = 0usize;
        for (at, _) in source.match_indices(needle) {
            let before = source[..at].chars().next_back();
            let after = source[at + needle.len()..].chars().next();
            if before.is_some_and(is_identifier_continue)
                || after.is_some_and(is_identifier_continue)
            {
                continue;
            }
            output.push_str(&source[cursor..at]);
            output.push_str(replacement);
            cursor = at + needle.len();
        }
        if cursor == 0 {
            return Err("Anchor not found".to_string());
        }
        output.push_str(&source[cursor..]);
        Ok(output)
    } else {
        Ok(source.replace(needle, replacement))
    }
}

fn insert_at_line(target: &str, at: usize, value: &str, after: bool) -> Result<String, String> {
    let line_start = target[..at].rfind('\n').map_or(0, |index| index + 1);
    let line_end = target[at..]
        .find('\n')
        .map_or(target.len(), |index| at + index);
    let line = &target[line_start..line_end];
    let indentation = indent(line);
    let inserted = value
        .split('\n')
        .map(|row| {
            if row.is_empty() {
                String::new()
            } else if row.starts_with(indentation) {
                row.to_string()
            } else {
                format!("{indentation}{row}")
            }
        })
        .collect::<Vec<_>>()
        .join("\n");
    let insertion = if after { line_end } else { line_start };
    let prefix = if after { "\n" } else { "" };
    let suffix = if after { "" } else { "\n" };
    Ok(format!(
        "{}{}{}{}{}",
        &target[..insertion],
        prefix,
        inserted,
        suffix,
        &target[insertion..]
    ))
}

fn span(before: &str, after: &str) -> Span {
    let mut start = 0usize;
    let mut end = before.len();
    let mut tail = after.len();
    while start < end && start < tail && before.as_bytes()[start] == after.as_bytes()[start] {
        start += 1;
    }
    while end > start && tail > start && before.as_bytes()[end - 1] == after.as_bytes()[tail - 1] {
        end -= 1;
        tail -= 1;
    }
    Span {
        start,
        end,
        value: after[start..tail].to_string(),
    }
}

fn merge(before: &str, mut changes: Vec<Span>) -> Result<String, String> {
    changes.sort_by_key(|change| (change.start, change.end));
    let mut cursor = 0usize;
    let mut result = String::new();
    let mut last = None;
    for change in changes {
        if change.start < cursor || (Some(change.start) == last && change.start == change.end) {
            return Err("Overlapping operations. Split the change or add context.".to_string());
        }
        result.push_str(&before[cursor..change.start]);
        result.push_str(&change.value);
        cursor = change.end;
        last = Some(change.start);
    }
    result.push_str(&before[cursor..]);
    Ok(result)
}

fn rebase(base: &str, current: &str, changes: Vec<Span>) -> Result<String, String> {
    let delta = current
        .find(base)
        .filter(|_| count_occurrences(current, base) == 1)
        .ok_or_else(|| "File changed at or near the target. Read again.".to_string())?;
    let mapped = changes
        .into_iter()
        .map(|change| Span {
            start: delta + change.start,
            end: delta + change.end,
            value: change.value,
        })
        .collect::<Vec<_>>();
    if mapped.iter().any(|change| {
        current.get(change.start..change.end) != base.get(change.start - delta..change.end - delta)
    }) {
        return Err("File changed at or near the target. Read again.".to_string());
    }
    merge(current, mapped)
}

fn line_offset(lines: &[&str], index: usize) -> usize {
    lines
        .iter()
        .enumerate()
        .take(index)
        .map(|(at, line)| line.len() + usize::from(at + 1 < lines.len()))
        .sum()
}

fn repeated_source(value: &str) -> bool {
    let length = value.len();
    length > 1 && length % 2 == 0 && value[..length / 2] == value[length / 2..]
}

fn fully_seen(source: &Source) -> bool {
    match (source.seen_start, source.seen_end) {
        (Some(start), Some(end)) => start == 1 && end >= source.base.split('\n').count(),
        _ => true,
    }
}

fn fully_seen_range(source: &Source, first: usize, last: usize) -> bool {
    match (source.seen_start, source.seen_end) {
        (Some(start), Some(end)) => first >= start && last <= end,
        _ => true,
    }
}

fn parsed_code(code: &str) -> bool {
    let mut stack = Vec::<char>::new();
    let bytes = code.as_bytes();
    let mut index = 0usize;
    let mut quote = None;
    let mut line_comment = false;
    let mut block_comment = false;
    while index < bytes.len() {
        let byte = bytes[index];
        if line_comment {
            if byte == b'\n' {
                line_comment = false;
            }
            index += 1;
            continue;
        }
        if block_comment {
            if byte == b'*' && bytes.get(index + 1) == Some(&b'/') {
                block_comment = false;
                index += 2;
            } else {
                index += 1;
            }
            continue;
        }
        if let Some(delimiter) = quote {
            if byte == b'\\' {
                index += 2;
            } else if byte == delimiter {
                quote = None;
                index += 1;
            } else {
                index += 1;
            }
            continue;
        }
        if byte == b'/' && bytes.get(index + 1) == Some(&b'/') {
            line_comment = true;
            index += 2;
            continue;
        }
        if byte == b'/' && bytes.get(index + 1) == Some(&b'*') {
            block_comment = true;
            index += 2;
            continue;
        }
        if byte == b'#' {
            line_comment = true;
            index += 1;
            continue;
        }
        if matches!(byte, b'\'' | b'"' | b'`') {
            quote = Some(byte);
            index += 1;
            continue;
        }
        match byte {
            b'(' | b'[' | b'{' => stack.push(byte as char),
            b')' => {
                if stack.pop() != Some('(') {
                    return false;
                }
            }
            b']' => {
                if stack.pop() != Some('[') {
                    return false;
                }
            }
            b'}' => {
                if stack.pop() != Some('{') {
                    return false;
                }
            }
            _ => {}
        }
        index += 1;
    }
    quote.is_none() && !block_comment && stack.is_empty()
}

fn structural(
    source: &Source,
    operation: &str,
    answers: &[LspAnswer],
) -> Result<(String, Option<(usize, usize)>), String> {
    let newline = operation
        .find('\n')
        .ok_or_else(|| "Expected @@:symbol name followed by before, after or rename".to_string())?;
    let target = operation
        .strip_prefix("@@:symbol ")
        .and_then(|value| value.split_once('\n').map(|(target, _)| target))
        .ok_or_else(|| "Expected @@:symbol name followed by before, after or rename".to_string())?;
    let (owner, name) = target
        .split_once("::")
        .map_or((None, target), |(owner, name)| (Some(owner), name));
    if source.path.to_ascii_lowercase().ends_with(".php") {
        return Err("Verified OMP PHP grammar required".to_string());
    }
    if !valid_identifier(name) {
        return Err("Expected @@:symbol name followed by before, after or rename".to_string());
    }
    let tail = &operation[newline + 1..];
    let (mode, body) = if let Some(value) = tail.strip_prefix("@@:before\n") {
        ("before", value)
    } else if let Some(value) = tail.strip_prefix("@@:after\n") {
        ("after", value)
    } else if let Some(value) = tail.strip_prefix("@@:rename ") {
        ("rename", value)
    } else {
        return Err("Expected @@:symbol name followed by before, after or rename".to_string());
    };
    let (line, column, end_line) = find_declaration(&source.base, owner, name)?;
    if mode == "rename" {
        let replacement = body.trim();
        if !valid_identifier(replacement) || contains_identifier(&source.base, replacement) {
            return Err("Rename requires Mason and a fresh identifier".to_string());
        }
        let answer = answers.iter().find(|answer| {
            answer.path == source.path && answer.line == line + 1 && answer.column == column + 1
        });
        let Some(answer) = answer else {
            return Ok((String::new(), Some((line + 1, column + 1))));
        };
        if answer.references.is_empty() {
            return Err("Missing declaration in Mason references".to_string());
        }
        let mut positions = Vec::<(usize, usize)>::new();
        for reference in &answer.references {
            if reference.start_line != reference.end_line
                || reference.end_character != reference.start_character + name.chars().count()
            {
                return Err("Stale or invalid reference".to_string());
            }
            let lines = source.base.split('\n').collect::<Vec<_>>();
            let Some(row) = lines.get(reference.start_line) else {
                return Err("Stale or invalid reference".to_string());
            };
            let chars = row.chars().collect::<Vec<_>>();
            let end = reference.start_character + name.chars().count();
            if end > chars.len()
                || chars[reference.start_character..end]
                    .iter()
                    .collect::<String>()
                    != name
            {
                return Err("Stale or invalid reference".to_string());
            }
            if reference.start_character > 0
                && chars[reference.start_character - 1].is_alphanumeric()
            {
                return Err("Stale or invalid reference".to_string());
            }
            if chars.get(end).is_some_and(|value| value.is_alphanumeric()) {
                return Err("Stale or invalid reference".to_string());
            }
            positions.push((reference.start_line, reference.start_character));
        }
        if !positions.contains(&(line, column)) {
            return Err("Missing declaration in Mason references".to_string());
        }
        positions.sort_by(|a, b| b.cmp(a));
        let mut lines = source
            .base
            .split('\n')
            .map(str::to_string)
            .collect::<Vec<_>>();
        for (row, character) in positions {
            let byte = lines[row]
                .char_indices()
                .nth(character)
                .map(|(at, _)| at)
                .unwrap_or(lines[row].len());
            let end = lines[row]
                .char_indices()
                .nth(character + name.chars().count())
                .map(|(at, _)| at)
                .unwrap_or(lines[row].len());
            lines[row].replace_range(byte..end, replacement);
        }
        return Ok((lines.join("\n"), None));
    }

    let lines = source
        .base
        .split('\n')
        .map(str::to_string)
        .collect::<Vec<_>>();
    let indent = lines[line]
        .chars()
        .take_while(|value| value.is_whitespace())
        .collect::<String>();
    let inserted = body
        .lines()
        .map(|row| {
            if row.is_empty() {
                String::new()
            } else {
                format!("{indent}{row}")
            }
        })
        .collect::<Vec<_>>()
        .join("\n");
    let at = if mode == "before" { line } else { end_line + 1 };
    let mut output = lines;
    let insert_lines = inserted.split('\n').map(str::to_string).collect::<Vec<_>>();
    output.splice(at..at, insert_lines);
    Ok((output.join("\n"), None))
}

fn find_declaration(
    code: &str,
    owner: Option<&str>,
    name: &str,
) -> Result<(usize, usize, usize), String> {
    let lines = code.split('\n').collect::<Vec<_>>();
    let mut class_stack: Vec<(String, i32)> = Vec::new();
    let mut hits = Vec::new();
    let mut depth = 0i32;
    for (index, line) in lines.iter().enumerate() {
        let trimmed = line.trim();
        let class_name = word_after(trimmed, "class");
        let active_owner = class_stack.last().map(|value| value.0.as_str());
        let owner_ok = owner.is_none() || active_owner == owner || class_name == owner;
        if owner_ok && line_has_declaration(line, name) {
            let column = line
                .find(name)
                .map(|at| line[..at].chars().count())
                .unwrap_or(0);
            let end_line = declaration_end(&lines, index);
            hits.push((index, column, end_line));
        }
        if let Some(class_name) = class_name {
            class_stack.push((class_name.to_string(), depth + brace_delta(line).max(0)));
        }
        depth += brace_delta(line);
        while class_stack
            .last()
            .is_some_and(|(_, class_depth)| depth < *class_depth)
        {
            class_stack.pop();
        }
    }
    if hits.len() != 1 {
        return Err(format!(
            "Expected one declaration of {name}; found {}",
            hits.len()
        ));
    }
    Ok(hits[0])
}

fn line_has_declaration(line: &str, name: &str) -> bool {
    if !contains_identifier(line, name) {
        return false;
    }
    line.contains(&format!("function {name}"))
        || line.contains(&format!("func {name}"))
        || line.contains(&format!("class {name}"))
        || line.contains(&format!("{name}("))
}

fn word_after<'a>(line: &'a str, word: &str) -> Option<&'a str> {
    let at = line.find(word)?;
    let rest = &line[at + word.len()..];
    if !rest
        .chars()
        .next()
        .is_some_and(|value| value.is_whitespace())
    {
        return None;
    }
    let rest = rest.trim_start();
    let end = rest
        .find(|value: char| !is_identifier_continue(value))
        .unwrap_or(rest.len());
    if end == 0 {
        None
    } else {
        Some(&rest[..end])
    }
}

fn brace_delta(line: &str) -> i32 {
    line.chars().fold(0, |value, ch| {
        value
            + if ch == '{' {
                1
            } else if ch == '}' {
                -1
            } else {
                0
            }
    })
}

fn declaration_end(lines: &[&str], start: usize) -> usize {
    let line = lines[start];
    let delta = brace_delta(line);
    if delta > 0 {
        let mut depth = delta;
        for (index, row) in lines.iter().enumerate().skip(start + 1) {
            depth += brace_delta(row);
            if depth <= 0 {
                return index;
            }
        }
    } else if line.trim_end().ends_with(':') {
        let indentation = indent(line).len();
        for (index, row) in lines.iter().enumerate().skip(start + 1) {
            if !row.trim().is_empty() && indent(row).len() <= indentation {
                return index.saturating_sub(1);
            }
        }
    }
    start
}
