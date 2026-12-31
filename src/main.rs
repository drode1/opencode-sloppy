#![forbid(unsafe_code)]

//! One frame is a header row, `v2 <name> <byte length>...`, followed by the fields without separators.
//! The host sends `plan`. The sidecar asks questions, each answered before the next one, and ends with `done` or
//! `error`. To stop earlier, the host closes the pipe.

use opencode_sloppy::{plan, Edit, Failure, Host, Result, Run, RunKind, Source, SOURCE};
use std::io::{self, BufRead, BufReader, Read, Write};

const PROTOCOL: &str = "v2";
const FRAME_LIMIT: usize = 134_217_728;

fn main() {
    if std::env::args().nth(1).as_deref() == Some("--source") {
        println!("{SOURCE}");
        return;
    }
    let mut wire = Wire {
        input: BufReader::new(io::stdin()),
        output: io::stdout(),
    };
    if let Err(error) = serve(&mut wire) {
        eprintln!("Sloppy sidecar: {error}");
        std::process::exit(1);
    }
}

fn serve(wire: &mut Wire) -> io::Result<()> {
    let Some((name, fields)) = wire.receive()? else {
        return Ok(());
    };
    let ("plan", [text]) = (name.as_str(), fields.as_slice()) else {
        return Err(invalid("a plan with one field expected"));
    };
    let mut session = Session { wire, broken: None };
    let result = plan(text, &mut session);
    if let Some(error) = session.broken {
        return Err(error);
    }
    match result {
        Ok(changes) => {
            let fields = changes
                .iter()
                .flat_map(|change| [change.path.as_str(), change.after.as_str()]);
            wire.send("done", &fields.collect::<Vec<_>>())
        }
        Err(Failure::Rejected(message)) => wire.send("error", &[&message]),
        Err(Failure::Broken) => Err(invalid("the host cannot be asked")),
    }
}

fn invalid(message: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

struct Wire {
    input: BufReader<io::Stdin>,
    output: io::Stdout,
}

impl Wire {
    fn send(&mut self, name: &str, fields: &[&str]) -> io::Result<()> {
        let mut header = format!("{PROTOCOL} {name}");
        for field in fields {
            header.push_str(&format!(" {}", field.len()));
        }
        header.push('\n');
        let mut output = self.output.lock();
        output.write_all(header.as_bytes())?;
        for field in fields {
            output.write_all(field.as_bytes())?;
        }
        output.flush()
    }

    /// Nothing means that the host closed the pipe.
    fn receive(&mut self) -> io::Result<Option<(String, Vec<String>)>> {
        let mut header = Vec::new();
        (&mut self.input)
            .take(4096)
            .read_until(b'\n', &mut header)?;
        if header.is_empty() {
            return Ok(None);
        }
        let header = String::from_utf8(header).map_err(|_| invalid("header is not text"))?;
        let mut words = header
            .strip_suffix('\n')
            .ok_or_else(|| invalid("header is not complete"))?
            .split(' ');
        if words.next() != Some(PROTOCOL) {
            return Err(invalid("unsupported protocol"));
        }
        let name = words.next().unwrap_or_default().to_string();
        let mut fields = Vec::new();
        for word in words {
            let size = word
                .parse::<usize>()
                .ok()
                .filter(|size| *size <= FRAME_LIMIT);
            let mut field = vec![0; size.ok_or_else(|| invalid("invalid field length"))?];
            self.input.read_exact(&mut field)?;
            fields.push(String::from_utf8(field).map_err(|_| invalid("field is not text"))?);
        }
        Ok(Some((name, fields)))
    }
}

struct Session<'a> {
    wire: &'a mut Wire,
    /// Why the pipe to the host cannot be used any more.
    broken: Option<io::Error>,
}

impl Session<'_> {
    fn ask(
        &mut self,
        name: &str,
        fields: &[&str],
    ) -> Result<std::result::Result<Vec<String>, String>> {
        let answer = self
            .wire
            .send(name, fields)
            .and_then(|()| self.wire.receive());
        match answer {
            Ok(Some((name, fields))) if name == "answer" => Ok(Ok(fields)),
            Ok(Some((name, mut fields))) if name == "failed" && fields.len() == 1 => {
                Ok(Err(fields.remove(0)))
            }
            other => {
                self.broken = Some(
                    other
                        .err()
                        .unwrap_or_else(|| invalid("no valid answer from the host")),
                );
                Err(Failure::Broken)
            }
        }
    }

    /// An answer that has to be there. The host ends the plan instead when it cannot give one.
    fn need(&mut self, name: &str, fields: &[&str]) -> Result<Vec<String>> {
        self.ask(name, fields)?.map_err(Failure::Rejected)
    }

    fn one(&mut self, name: &str, fields: &[&str]) -> Result<String> {
        self.need(name, fields)?.pop().ok_or_else(|| self.bad())
    }

    fn bad(&mut self) -> Failure {
        self.broken = Some(invalid("incomplete answer from the host"));
        Failure::Broken
    }
}

impl Host for Session<'_> {
    fn read(&mut self, path: &str) -> Result<Source> {
        let mut fields = self.need("read", &[path])?.into_iter();
        let current = fields.next().ok_or_else(|| self.bad())?;
        Ok(Source {
            current,
            base: fields.next(),
        })
    }

    fn seen(&mut self, path: &str, first: usize, last: usize) -> Result<bool> {
        Ok(self.one("seen", &[path, &first.to_string(), &last.to_string()])? == "1")
    }

    fn edit(&mut self, edit: Edit<'_>) -> Result<std::result::Result<String, String>> {
        let whole = if edit.whole { "1" } else { "0" };
        let mut fields = vec![edit.path, whole, edit.operation];
        fields.extend(edit.target);
        match self.ask("edit", &fields)? {
            Ok(mut fields) => fields.pop().map(Ok).ok_or_else(|| self.bad()),
            Err(message) => Ok(Err(message)),
        }
    }

    fn symbol(&mut self, path: &str, operation: &str) -> Result<String> {
        self.one("symbol", &[path, operation])
    }

    fn runs(&mut self, path: &str) -> Result<Option<Vec<Run>>> {
        let fields = self.need("runs", &[path])?;
        let Some(text) = fields.first() else {
            return Ok(None);
        };
        let run = |word: &str| {
            let kind = match word.chars().next()? {
                '=' => RunKind::Same,
                '+' => RunKind::Added,
                '-' => RunKind::Removed,
                _ => return None,
            };
            Some(Run {
                kind,
                count: word[1..].parse().ok()?,
            })
        };
        let runs = text
            .split_ascii_whitespace()
            .map(run)
            .collect::<Option<Vec<_>>>();
        runs.map(Some).ok_or_else(|| self.bad())
    }

    fn breaks_syntax(&mut self, path: &str, after: &str) -> Result<bool> {
        Ok(self.one("syntax", &[path, after])? == "1")
    }
}
