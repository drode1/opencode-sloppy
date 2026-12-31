#![forbid(unsafe_code)]

//! The Sloppy planner. It reads the batch, checks coordinates and conflicts, and joins the results.
//! Matching, replacing and parsing code belong to the OMP engine in the host. They are asked for through [`Host`]
//! and must not be written again here: a second matcher edits differently from the first one.

/// Identifies the sources a binary was built from. The package check compares it with the repository.
pub const SOURCE: &str = match option_env!("SLOPPY_SOURCE") {
    Some(value) => value,
    None => "sloppy-source:unverified",
};

const FILE_LIMIT: usize = 4_194_304;
const WORK_LIMIT: usize = 67_108_864;
const TEXT_LIMIT: usize = 16_777_216;
const ELLIPSIS: char = '…';
const EXPECTED_REPLACEMENT: &str = "Expected one replacement per @@:find; no files written";
const CHANGED_NEAR: &str = "File changed at or near the target. Read again.";

#[derive(Debug)]
pub enum Failure {
    /// A message for the model.
    Rejected(String),
    /// The host cannot be asked any more.
    Broken,
}

impl From<String> for Failure {
    fn from(message: String) -> Self {
        Self::Rejected(message)
    }
}

impl From<&str> for Failure {
    fn from(message: &str) -> Self {
        Self::Rejected(message.to_string())
    }
}

pub type Result<T> = std::result::Result<T, Failure>;

#[derive(Clone, Debug)]
pub struct Source {
    pub current: String,
    /// The text the model has seen, when it differs from the current one.
    pub base: Option<String>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RunKind {
    Same,
    Added,
    Removed,
}

#[derive(Clone, Copy, Debug)]
pub struct Run {
    pub kind: RunKind,
    pub count: usize,
}

pub struct Edit<'a> {
    pub path: &'a str,
    /// A line range of the base text, or nothing for the whole of it.
    pub target: Option<&'a str>,
    /// The operation without its `@@:find` row.
    pub operation: &'a str,
    /// The operation makes the finished file by itself, so the engine may judge its syntax.
    pub whole: bool,
}

pub trait Host {
    fn read(&mut self, path: &str) -> Result<Source>;
    fn seen(&mut self, path: &str, first: usize, last: usize) -> Result<bool>;
    /// The inner error is the engine's explanation of an operation it did not apply.
    fn edit(&mut self, edit: Edit<'_>) -> Result<std::result::Result<String, String>>;
    fn symbol(&mut self, path: &str, operation: &str) -> Result<String>;
    /// Line runs that turn the base text into the current one, or nothing when they differ too much.
    fn runs(&mut self, path: &str) -> Result<Option<Vec<Run>>>;
    fn breaks_syntax(&mut self, path: &str, after: &str) -> Result<bool>;
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Change {
    pub path: String,
    pub after: String,
}

#[derive(Clone, Debug)]
struct Span {
    start: usize,
    end: usize,
    value: String,
}

pub fn plan(text: &str, host: &mut impl Host) -> Result<Vec<Change>> {
    let input = text.replace("\r\n", "\n");
    if !input.starts_with("@@:open ") || input.contains(['\r', '\0']) || length(&input) > FILE_LIMIT
    {
        return Err("Expected @@:open path".into());
    }
    let sections = split_before(strip_patch_trailer(&input), |row| {
        row.starts_with("@@:open ")
    });
    if sections.len() > 64 {
        return Err("Expected 1-64 files".into());
    }

    let mut files = Vec::with_capacity(sections.len());
    let mut texts = 0usize;
    let mut work = 0usize;
    let mut count = 0usize;
    for (section_index, section) in sections.iter().enumerate() {
        let (head, raw) = section.split_once('\n').unwrap_or((section, ""));
        let path = trim(&head["@@:open".len()..]);
        if path.is_empty()
            || !["find", "symbol", "before", "after", "repn"]
                .iter()
                .any(|name| is_header(raw, name))
        {
            return Err("Expected @@:find or @@:symbol".into());
        }
        let source = host.read(path)?;
        let before = source.current.as_str();
        let base = source.base.as_deref().unwrap_or(before);
        let stale = base != before;
        if base.contains('\0') || before.contains('\0') {
            return Err(format!("Binary file: {path}").into());
        }
        let base_length = length(base);
        if base_length > FILE_LIMIT || length(before) > FILE_LIMIT {
            return Err("File exceeds Sloppy limit".into());
        }
        let body = expand_insertion(expand_renames(raw, base, base_length)?, base);
        if raw.starts_with("@@:repn\n") && !host.seen(path, 1, base.split('\n').count())? {
            return Err("Read the whole file before using short @@:repn.".into());
        }
        let operations = split_before(&body, |row| {
            is_header(row, "find") || is_header(row, "symbol")
        });
        count += operations.len();
        work += operations.len() * base_length;
        if count > 128 || work > WORK_LIMIT {
            return Err("Split this batch".into());
        }

        let mut changes = Vec::with_capacity(operations.len());
        let mut anchors = Vec::<(usize, usize)>::new();
        for (index, operation) in operations.iter().enumerate() {
            if operation.starts_with("@@:symbol ") {
                if stale || operations.len() != 1 {
                    return Err("Read again and submit one symbol operation".into());
                }
                changes.push(span(base, &host.symbol(path, operation)?));
                continue;
            }

            let (range, mut rest) = parse_find(operation)?;
            // Splitting consumes the newline that ends the last body row. Restore it for blank rows, which can be
            // the entire requested edit.
            let followed = index + 1 < operations.len() || section_index + 1 < sections.len();
            let restored;
            if followed && operation.ends_with('\n') {
                restored = format!("{rest}\n");
                rest = &restored;
            }
            let needle = decode_anchor(rest.split("\n@@:").next().unwrap_or(rest));
            if needle.is_empty() {
                return Err("Empty anchor; no files written".into());
            }
            refuse_misplaced_rename(rest, &needle)?;

            let (start, end) = match range {
                None => (0, base.len()),
                Some((first, last)) => {
                    if !host.seen(path, first, last)? {
                        return Err(
                            "Read the requested line range before using coordinates.".into()
                        );
                    }
                    let (start, end) = line_range(base, first, last).ok_or("Invalid line range")?;
                    if !base[start..end].replace("\r\n", "\n").contains(&needle) {
                        return Err("Coordinate mismatch. Read again.".into());
                    }
                    (start, end)
                }
            };
            let target = &base[start..end];
            if stale
                && (needle.contains(ELLIPSIS)
                    || rest.contains("\n@@:repn")
                    || !target.contains(&needle)
                    || only_match(base, &needle).is_none()
                    || only_match(before, &needle).is_none())
            {
                return Err("File changed. Read again before using this anchor.".into());
            }
            let edit = Edit {
                path,
                target: range.map(|_| target),
                operation: rest,
                whole: operations.len() == 1 && range.is_none(),
            };
            let after = apply_one(
                host,
                edit,
                target,
                &needle,
                range.map_or(0, |(first, _)| first - 1),
            )?;
            let unique = only_match(target, &needle).filter(|_| !needle.contains(ELLIPSIS));
            let renamed = if unique.is_none() {
                rename_spans(target, rest, &needle, &after)
            } else {
                None
            };
            // Reserve the full match, including unchanged prefixes and suffixes.
            // A minimal character diff alone would accept old -> new plus old -> old2.
            if operations.len() > 1 {
                match (&renamed, unique) {
                    (Some(spans), _) => anchors.extend(
                        spans
                            .iter()
                            .map(|span| (start + span.start, start + span.end)),
                    ),
                    (None, Some(at)) => anchors.push((start + at, start + at + needle.len())),
                    (None, None) => anchors.push((start, end)),
                }
            }
            for change in renamed.unwrap_or_else(|| vec![span(target, &after)]) {
                changes.push(Span {
                    start: change.start + start,
                    end: change.end + start,
                    value: change.value,
                });
            }
        }

        anchors.sort_unstable();
        if anchors.windows(2).any(|pair| pair[1].0 < pair[0].1) {
            return Err(
                "Overlapping or uncertain operations. Add line ranges or split this batch.".into(),
            );
        }

        let after = if stale {
            rebase(base, before, changes, host.runs(path)?)?
        } else {
            merge(base, changes)?
        };
        let after_length = length(&after);
        texts += length(before) + after_length;
        if before == after || after_length > FILE_LIMIT || texts > TEXT_LIMIT {
            return Err("No change or batch too large".into());
        }
        if host.breaks_syntax(path, &after)? {
            return Err(format!("Syntax regression: {path}").into());
        }
        files.push(Change {
            path: path.to_string(),
            after,
        });
    }
    Ok(files)
}

fn apply_one(
    host: &mut impl Host,
    edit: Edit<'_>,
    target: &str,
    needle: &str,
    offset: usize,
) -> Result<String> {
    if let Some(replaced) = replace_line(target, edit.operation, needle)? {
        return Ok(replaced);
    }
    let repaired = if target.contains(needle) {
        None
    } else {
        recover_indent(target, edit.operation, needle)
    };
    let operation = edit.operation;
    let message = match host.edit(Edit {
        operation: repaired.as_deref().unwrap_or(operation),
        ..edit
    })? {
        Ok(after) => return Ok(after),
        Err(message) => message,
    };
    if !trim(needle).is_empty() && !needle.contains('\n') && !operation.contains("\n@@:repn") {
        let alternatives = target
            .split('\n')
            .enumerate()
            .filter(|(_, line)| line.contains(needle))
            .take(4)
            .map(|(index, _)| format!("@@:find {}", index + 1 + offset))
            .collect::<Vec<_>>();
        if alternatives.len() > 1 {
            return Err(format!("{message}\nRetry with {}.", alternatives.join(" or ")).into());
        }
    }
    Err(message.into())
}

/// The places changed by a rename of every match, so that other operations can work between them.
/// Known only when these replacements alone give the engine's own result.
fn rename_spans(target: &str, operation: &str, needle: &str, after: &str) -> Option<Vec<Span>> {
    let name = operation
        .strip_prefix(needle)?
        .strip_prefix("\n@@:repn\n")
        .map(trim_end)?;
    if !is_identifier(needle) || !is_identifier(name) {
        return None;
    }
    let spans = identifiers(target, needle)
        .map(|at| Span {
            start: at,
            end: at + needle.len(),
            value: name.to_string(),
        })
        .collect::<Vec<_>>();
    let mut result = String::with_capacity(after.len());
    let mut end = 0;
    for span in &spans {
        result.push_str(&target[end..span.start]);
        result.push_str(name);
        end = span.end;
    }
    result.push_str(&target[end..]);
    (result == after).then_some(spans)
}

/// Exact whole-line substitution in a large text: no capture, escaping, indentation repair or newline decisions.
fn replace_line(target: &str, operation: &str, needle: &str) -> Result<Option<String>> {
    let plain = |text: &str| !text.contains(['\r', '\n', '\\', ELLIPSIS]) && !trim(text).is_empty();
    let Some(replacement) = operation
        .strip_prefix(needle)
        .and_then(|rest| rest.strip_prefix("\n@@:rep\n"))
    else {
        return Ok(None);
    };
    if operation.contains("@@\u{200b}")
        || !plain(needle)
        || !plain(replacement)
        || length(target) <= 32_768
        || target.contains('\r')
    {
        return Ok(None);
    }
    let Some(at) = only_match(target, needle) else {
        return Ok(None);
    };
    let (head, tail) = (&target[..at], &target[at + needle.len()..]);
    if !(head.is_empty() || head.ends_with('\n')) || !(tail.is_empty() || tail.starts_with('\n')) {
        return Ok(None);
    }
    if replacement == needle {
        return Err("No change".into());
    }
    Ok(Some(format!("{head}{replacement}{tail}")))
}

/// The operation with the indentation the file really has, when only the common indent differs.
fn recover_indent(target: &str, operation: &str, needle: &str) -> Option<String> {
    let replacement = operation.strip_prefix(needle)?.strip_prefix("\n@@:rep\n")?;
    if !needle.contains('\n') || operation.contains(['\\', ELLIPSIS]) {
        return None;
    }
    let text = target.replace("\r\n", "\n");
    let lines = text.split('\n').collect::<Vec<_>>();
    let seek = needle.split('\n').collect::<Vec<_>>();
    let insert = replacement.split('\n').collect::<Vec<_>>();
    if seek.len() > 64 || seek.iter().any(|row| trim(row).is_empty()) || trim(insert[0]).is_empty()
    {
        return None;
    }
    let original = indent(seek[0]);
    if !insert
        .iter()
        .all(|row| row.is_empty() || row.starts_with(original))
    {
        return None;
    }
    let mut matches = lines.windows(seek.len()).filter(|rows| {
        rows.iter()
            .zip(&seek)
            .all(|(row, wanted)| trim_start(row) == trim_start(wanted))
    });
    let actual = matches.next()?;
    if matches.next().is_some() {
        return None;
    }
    let found = indent(actual[0]);
    // Only change the common indent. Never flatten nested blocks.
    if !actual.iter().zip(&seek).all(|(row, wanted)| {
        matches!((row.strip_prefix(found), wanted.strip_prefix(original)), (Some(a), Some(b)) if a == b)
    }) {
        return None;
    }
    let body = insert
        .iter()
        .map(|row| {
            if row.is_empty() {
                String::new()
            } else {
                format!("{found}{}", &row[original.len()..])
            }
        })
        .collect::<Vec<_>>();
    Some(format!(
        "{}\n@@:rep\n{}",
        actual.join("\n"),
        body.join("\n")
    ))
}

/// A block followed by two bare names is often a malformed rename.
/// Never silently turn the entire matched block into those two lines.
fn refuse_misplaced_rename(operation: &str, needle: &str) -> Result<()> {
    let name = |row: &str| {
        let row = row.trim_matches([' ', '\t']);
        let mut chars = row.chars();
        let start = |ch: char| ch.is_alphabetic() || ch == '_' || ch == '$';
        (chars.next().is_some_and(start) && chars.all(|ch| start(ch) || ch.is_numeric()))
            .then(|| row.to_string())
    };
    let Some((_, body)) = operation.split_once("\n@@:repn") else {
        return Ok(());
    };
    let mut rows = trim_end(body).split('\n');
    if !rows
        .next()
        .is_some_and(|row| row.trim_matches([' ', '\t']).is_empty())
    {
        return Ok(());
    }
    let (Some(from), Some(to), None) = (
        rows.next().and_then(name),
        rows.next().and_then(name),
        rows.next(),
    ) else {
        return Ok(());
    };
    if needle != from && needle.contains(&from) {
        return Err(format!(
            "Ambiguous @@:repn; no files written. For a rename use:\n@@:find\n{from}\n@@:repn\n{to}\nFor one block use @@:rep."
        )
        .into());
    }
    Ok(())
}

type Range = Option<(usize, usize)>;

/// The line range of an operation and its rows after the `@@:find` header.
fn parse_find(operation: &str) -> Result<(Range, &str)> {
    let parsed = operation
        .strip_prefix("@@:find")
        .and_then(|text| text.split_once('\n'))
        .and_then(|(head, rest)| {
            let range = if head.is_empty() {
                None
            } else {
                let numbers = head.strip_prefix(' ')?;
                let (first, last) = numbers.split_once('-').unwrap_or((numbers, numbers));
                Some((line_number(first)?, line_number(last)?))
            };
            Some((range, rest))
        });
    let (range, rest) = parsed.ok_or(EXPECTED_REPLACEMENT)?;
    let mut headers = rest.split('\n').filter(|row| row.starts_with("@@:"));
    let directive = headers.next().is_some_and(|row| {
        ["@@:rep", "@@:repn", "@@:before", "@@:after"].contains(&row.trim_end_matches([' ', '\t']))
    });
    if !directive || headers.next().is_some() {
        return Err(EXPECTED_REPLACEMENT.into());
    }
    Ok((range, rest))
}

fn line_number(text: &str) -> Option<usize> {
    let valid = !text.starts_with('0')
        && !text.is_empty()
        && text.bytes().all(|byte| byte.is_ascii_digit());
    valid.then(|| text.parse().unwrap_or(usize::MAX))
}

/// Byte offsets of a line range, with the newline that ends it.
fn line_range(text: &str, first: usize, last: usize) -> Option<(usize, usize)> {
    let mut start = None;
    let mut offset = 0;
    for (index, row) in text.split('\n').enumerate() {
        if index + 1 == first {
            start = Some(offset);
        }
        offset = (offset + row.len() + 1).min(text.len());
        if index + 1 == last {
            return start.map(|start| (start, offset));
        }
    }
    None
}

/// Accept only a complete section of bare rename pairs. Never reinterpret a replacement inside a normal `@@:find`
/// or infer names from surrounding code.
fn expand_renames(raw: &str, source: &str, source_length: usize) -> Result<String> {
    let Some(body) = raw.strip_prefix("@@:repn\n") else {
        return Ok(raw.to_string());
    };
    let pairs = body
        .strip_suffix('\n')
        .unwrap_or(body)
        .split("\n@@:repn\n")
        .collect::<Vec<_>>();
    if pairs.len() > 128 || pairs.len() * source_length > WORK_LIMIT {
        return Err("Split this batch".into());
    }
    let mut used = Vec::<&str>::new();
    let mut result = Vec::with_capacity(pairs.len());
    for pair in pairs {
        let (from, to) = pair
            .split_once('\n')
            .filter(|(from, to)| is_identifier(from) && is_identifier(to))
            .ok_or("Expected @@:find followed by @@:repn")?;
        if from.len() > 256 || to.len() > 256 {
            return Err("Use explicit @@:find and @@:repn.".into());
        }
        if from == to
            || used.contains(&from)
            || used.contains(&to)
            || !contains_identifier(source, from)
            || contains_identifier(source, to)
        {
            return Err("Ambiguous short rename. Use explicit @@:find and @@:repn.".into());
        }
        used.extend([from, to]);
        result.push(format!("@@:find\n{from}\n@@:repn\n{to}"));
    }
    Ok(result.join("\n"))
}

/// Recover common short insertion forms only when they identify one complete line.
fn expand_insertion(body: String, source: &str) -> String {
    let short = || {
        let (direction, rest) = ["before", "after"].into_iter().find_map(|name| {
            let rest = body.strip_prefix("@@:")?.strip_prefix(name)?;
            Some((name, rest.strip_prefix([' ', '\n'])?))
        })?;
        let (anchor, value) = rest.split_once('\n')?;
        Some((direction, anchor, value))
    };
    let inline = || {
        let (anchor, rest) = body.strip_prefix("@@:find ")?.split_once('\n')?;
        let (row, value) = rest.split_once('\n')?;
        let direction = match row {
            "@@:before" => "before",
            "@@:after" => "after",
            _ => return None,
        };
        Some((direction, anchor, value))
    };
    let Some((direction, anchor, value)) = short().or_else(inline) else {
        return body;
    };
    if length(trim(anchor)) < 3
        || value.is_empty()
        || anchor
            .bytes()
            .all(|byte| byte.is_ascii_digit() || byte == b'-')
        || value.split('\n').any(|row| row.starts_with("@@:"))
        || anchor.contains(['\\', ELLIPSIS])
    {
        return body;
    }
    let text = source.replace("\r\n", "\n");
    let wanted = trim_start(anchor);
    let mut hits = text
        .split('\n')
        .filter(|row| trim_start(row).starts_with(wanted));
    let (Some(hit), None) = (hits.next(), hits.next()) else {
        return body;
    };
    let cut = anchor.ends_with(is_word) && trim_start(hit)[wanted.len()..].starts_with(is_word);
    if hit.starts_with("@@:") || cut {
        return body;
    }
    format!("@@:find\n{hit}\n@@:{direction}\n{value}")
}

/// OMP removes a closer a provider added before it parses Sloppy. Only blank lines or fences may follow it.
fn strip_patch_trailer(input: &str) -> &str {
    let mut end = input.len();
    while end > 0 {
        let start = input[..end].rfind('\n').map_or(0, |at| at + 1);
        let row = &input[start..end];
        if is_patch_closer(row) {
            return &input[..start];
        }
        let fence = row.trim_start_matches([' ', '\t']);
        if !trim(row).is_empty() && !fence.starts_with("```") && !fence.starts_with("~~~") {
            break;
        }
        end = start.saturating_sub(1);
    }
    input
}

/// `*** End Patch` at the start of a row, in any letter case.
fn is_patch_closer(row: &str) -> bool {
    let word = |text: &str, word: &str| {
        let rest = text.trim_start_matches([' ', '\t']);
        (rest.len() < text.len()
            && rest
                .get(..word.len())
                .is_some_and(|head| head.eq_ignore_ascii_case(word)))
        .then(|| rest[word.len()..].to_string())
    };
    row.strip_prefix("***")
        .and_then(|rest| word(rest, "end"))
        .and_then(|rest| word(&rest, "patch"))
        .is_some_and(|rest| trim(&rest).is_empty())
}

/// Match the native parser's decoded anchor for coordinate and conflict checks.
/// Never turn quoted file text into directives before splitting.
fn decode_anchor(text: &str) -> String {
    let rows = text.split('\n').map(|row| {
        let literal = row.strip_prefix('\\').filter(|rest| {
            let quoted = rest.trim_start_matches('\\');
            quoted.strip_prefix("@@:").is_some_and(|name| {
                name.starts_with(|ch: char| ch.is_ascii_alphabetic()) || trim(name).is_empty()
            }) || is_patch_closer(quoted)
        });
        literal.unwrap_or(row)
    });
    let decoded = rows.collect::<Vec<_>>().join("\n");
    let mut result = String::with_capacity(decoded.len());
    let mut rest = decoded.as_str();
    while let Some(at) = rest.find("@@\u{200b}") {
        let after = &rest[at + "@@\u{200b}".len()..];
        let header = after
            .trim_start_matches('\u{200b}')
            .strip_prefix(':')
            .is_some_and(|name| {
                ["open", "find", "repn", "rep", "before", "after"]
                    .iter()
                    .any(|word| {
                        name.strip_prefix(word)
                            .is_some_and(|tail| !tail.starts_with(is_word))
                    })
            });
        result.push_str(&rest[..at + 2]);
        if !header {
            result.push('\u{200b}');
        }
        rest = after;
    }
    result + rest
}

/// Splits at the newline before every row that starts a new part.
fn split_before(text: &str, starts: impl Fn(&str) -> bool) -> Vec<&str> {
    let mut parts = Vec::new();
    let mut start = 0;
    for (at, _) in text.match_indices('\n') {
        if starts(&text[at + 1..]) {
            parts.push(&text[start..at]);
            start = at + 1;
        }
    }
    parts.push(&text[start..]);
    parts
}

fn is_header(text: &str, name: &str) -> bool {
    text.strip_prefix("@@:")
        .and_then(|rest| rest.strip_prefix(name))
        .is_some_and(|rest| rest.is_empty() || rest.starts_with(is_space))
}

/// The smallest replacement that turns one text into the other, on character boundaries.
fn span(before: &str, after: &str) -> Span {
    let (a, b) = (before.as_bytes(), after.as_bytes());
    let mut start = a.iter().zip(b).take_while(|(x, y)| x == y).count();
    while !before.is_char_boundary(start) || !after.is_char_boundary(start) {
        start -= 1;
    }
    let mut same = a[start..]
        .iter()
        .rev()
        .zip(b[start..].iter().rev())
        .take_while(|(x, y)| x == y)
        .count();
    while !before.is_char_boundary(a.len() - same) || !after.is_char_boundary(b.len() - same) {
        same -= 1;
    }
    let (end, tail) = (a.len() - same, b.len() - same);
    // An insertion can share its first characters with the text it precedes. Take it back to the start of the line,
    // or an insertion made before that line would be sorted ahead of it.
    if start == end {
        let size = tail - start;
        let mut at = start;
        while at > 0 && a[at - 1] != b'\n' && a[at - 1] == b[at - 1 + size] {
            at -= 1;
        }
        if at == 0 || a[at - 1] == b'\n' {
            return Span {
                start: at,
                end: at,
                value: after[at..at + size].to_string(),
            };
        }
    }
    Span {
        start,
        end,
        value: after[start..tail].to_string(),
    }
}

fn merge(before: &str, mut changes: Vec<Span>) -> Result<String> {
    changes.sort_by_key(|change| (change.start, change.end));
    let mut cursor = 0;
    let mut last = None;
    let mut result = String::with_capacity(before.len());
    for Span { start, end, value } in changes {
        if start < cursor || (Some(start) == last && start == end) {
            return Err("Overlapping operations. Split the change or add context.".into());
        }
        result.push_str(&before[cursor..start]);
        result.push_str(&value);
        last = Some(start);
        cursor = end;
    }
    result.push_str(&before[cursor..]);
    Ok(result)
}

/// Moves changes of the text the model saw to the current one.
/// A changed anchor must never silently resolve to another occurrence.
fn rebase(base: &str, current: &str, changes: Vec<Span>, runs: Option<Vec<Run>>) -> Result<String> {
    let offsets = |text: &str| {
        let mut result = vec![0];
        result.extend(text.match_indices('\n').map(|(at, _)| at + 1));
        result.push(text.len());
        result
    };
    let (a, b) = (offsets(base), offsets(current));
    let (mut i, mut j) = (0, 0);
    let mut mapped = Vec::with_capacity(changes.len());
    for run in runs.ok_or(CHANGED_NEAR)? {
        if run.kind == RunKind::Same {
            let (from, to) = (
                *a.get(i).ok_or(CHANGED_NEAR)?,
                *a.get(i + run.count).ok_or(CHANGED_NEAR)?,
            );
            let moved = *b.get(j).ok_or(CHANGED_NEAR)?;
            for change in &changes {
                let edge = change.start == change.end && (change.start == from || change.end == to);
                if change.start < from || change.end > to || edge {
                    continue;
                }
                let (start, end) = (change.start - from + moved, change.end - from + moved);
                if current.get(start..end) != Some(&base[change.start..change.end]) {
                    return Err(CHANGED_NEAR.into());
                }
                mapped.push(Span {
                    start,
                    end,
                    value: change.value.clone(),
                });
            }
        }
        if run.kind != RunKind::Added {
            i += run.count;
        }
        if run.kind != RunKind::Removed {
            j += run.count;
        }
    }
    if mapped.len() != changes.len() {
        return Err(CHANGED_NEAR.into());
    }
    merge(current, mapped)
}

/// The offset of the needle when the text has it once, overlapping matches included.
fn only_match(text: &str, needle: &str) -> Option<usize> {
    let at = text.find(needle)?;
    (text.rfind(needle) == Some(at)).then_some(at)
}

fn is_identifier(text: &str) -> bool {
    !text.starts_with(|ch: char| ch.is_ascii_digit())
        && !text.is_empty()
        && text.chars().all(is_word)
}

/// Whole names only, as the engine matches them: `foo` is not a part of `$foo`.
fn identifiers<'a>(source: &'a str, name: &'a str) -> impl Iterator<Item = usize> + 'a {
    let joined = |ch: char| is_word(ch) || ch == '$';
    source
        .match_indices(name)
        .map(|(at, _)| at)
        .filter(move |at| {
            !source[..*at].ends_with(joined) && !source[at + name.len()..].starts_with(joined)
        })
}

fn contains_identifier(source: &str, name: &str) -> bool {
    identifiers(source, name).next().is_some()
}

fn is_word(ch: char) -> bool {
    ch.is_ascii_alphanumeric() || ch == '_'
}

/// Whitespace as JavaScript and the host understand it.
fn is_space(ch: char) -> bool {
    ch == '\u{feff}' || (ch.is_whitespace() && ch != '\u{85}')
}

fn trim(text: &str) -> &str {
    text.trim_matches(is_space)
}

fn trim_start(text: &str) -> &str {
    text.trim_start_matches(is_space)
}

fn trim_end(text: &str) -> &str {
    text.trim_end_matches(is_space)
}

fn indent(row: &str) -> &str {
    &row[..row.len() - trim_start(row).len()]
}

/// Length in the units the host's limits use, so that a file is not refused for its alphabet.
fn length(text: &str) -> usize {
    text.chars().map(char::len_utf16).sum()
}
