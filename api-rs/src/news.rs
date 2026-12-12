//! `GET /news?coin=`: up to four CoinGecko headlines for a coin and a FOMO/FUD reading of their titles.
//! Ported from the former Node API (`api/src/news.ts`).
use std::time::Duration;

use serde::Serialize;
use serde_json::Value;

use crate::cg::Cg;

const FOMO: &[&str] = &[
    "surge", "surges", "surged", "rally", "rallies", "soars", "soaring", "breakout", "upgrade", "upgraded", "dividends", "dividend", "bullish",
    "all-time", "skyrocket", "jumps", "jumped", "record high",
];
const FUD: &[&str] = &[
    "crash", "crashes", "crashed", "plunge", "plunges", "plunged", "selloff", "sell-off", "lawsuit", "hacked", "hack", "downgrade", "downgraded",
    "bankruptcy", "fraud", "bearish", "investigation", "collapse", "collapsed", "warning",
];

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Headline {
    pub title: String,
    pub url: String,
    pub source: String,
    pub posted_at: String,
    /// CoinGecko article image. Empty when missing or not https, and then omitted from JSON.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub image: String,
    /// Byline. Empty when missing, and then omitted from JSON.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub author: String,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
pub struct NewsMood {
    pub verdict: &'static str,
    pub index: f64,
    pub words: Vec<String>,
    pub up: u32,
    pub down: u32,
    pub total: u32,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
pub struct News {
    pub headlines: Vec<Headline>,
    pub mood: NewsMood,
}

fn is_word(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

/// JavaScript `\bword\b`, case-insensitive (ASCII).
pub fn has_word(title: &str, word: &str) -> bool {
    let t = title.to_lowercase();
    let w = word.to_lowercase();
    if w.is_empty() {
        return false;
    }
    let mut from = 0;
    while let Some(pos) = t[from..].find(&w) {
        let start = from + pos;
        let end = start + w.len();
        let before_ok = !t[..start].chars().next_back().is_some_and(is_word);
        let after_ok = !t[end..].chars().next().is_some_and(is_word);
        let w_starts_word = w.chars().next().is_some_and(is_word);
        let w_ends_word = w.chars().next_back().is_some_and(is_word);
        // \b is a transition between word and non-word; at string edges the outside counts as non-word.
        let left = if w_starts_word { before_ok } else { !before_ok };
        let right = if w_ends_word { after_ok } else { !after_ok };
        if left && right {
            return true;
        }
        from = start + w.chars().next().map_or(1, char::len_utf8);
        if from >= t.len() {
            break;
        }
    }
    false
}

pub fn judge_headlines(titles: &[&str]) -> NewsMood {
    let (mut up, mut down) = (0u32, 0u32);
    let mut words: Vec<String> = Vec::new();
    for title in titles {
        let fomo: Vec<&str> = FOMO.iter().copied().filter(|w| has_word(title, w)).collect();
        let fud: Vec<&str> = FUD.iter().copied().filter(|w| has_word(title, w)).collect();
        if !fomo.is_empty() && fud.is_empty() {
            up += 1;
        }
        if !fud.is_empty() && fomo.is_empty() {
            down += 1;
        }
        for word in fomo.iter().chain(fud.iter()) {
            let lower = word.to_lowercase();
            if !words.contains(&lower) {
                words.push(lower);
            }
        }
    }
    let sum = i64::from(up) - i64::from(down);
    let verdict = if sum >= 2 {
        "fomo"
    } else if sum <= -2 {
        "fud"
    } else {
        "neutral"
    };
    let index = if verdict == "neutral" { 50.0 } else { (50 + sum * 15).clamp(0, 100) as f64 };
    NewsMood { verdict, index, words, up, down, total: titles.len() as u32 }
}

pub fn valid_coin_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 80 && id.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

pub fn headlines_from(body: &Value) -> Vec<Headline> {
    body.as_array()
        .map(|items| {
            items
                .iter()
                .filter(|item| {
                    item.get("title").is_some_and(Value::is_string) && item.get("url").and_then(Value::as_str).is_some_and(|u| u.starts_with("https://"))
                })
                .take(4)
                .map(|item| Headline {
                    title: item["title"].as_str().unwrap_or("").to_string(),
                    url: item["url"].as_str().unwrap_or("").to_string(),
                    source: item.get("source_name").and_then(Value::as_str).filter(|s| !s.is_empty()).unwrap_or("CoinGecko").to_string(),
                    posted_at: item.get("posted_at").and_then(Value::as_str).unwrap_or("").to_string(),
                    image: item
                        .get("image")
                        .and_then(Value::as_str)
                        .filter(|s| s.starts_with("https://"))
                        .unwrap_or("")
                        .to_string(),
                    author: item.get("author").and_then(Value::as_str).filter(|s| !s.is_empty()).unwrap_or("").to_string(),
                })
                .collect()
        })
        .unwrap_or_default()
}

pub async fn load_news(cg: &Cg, coin_id: &str) -> News {
    if !valid_coin_id(coin_id) {
        return News { headlines: Vec::new(), mood: judge_headlines(&[]) };
    }
    let body = cg.get(&format!("/news?coin_id={}", crate::sessiondesk::encode_uri_component(coin_id)), Duration::from_secs(5 * 60)).await.ok();
    let headlines = body.as_deref().map(headlines_from).unwrap_or_default();
    let titles: Vec<&str> = headlines.iter().map(|h| h.title.as_str()).collect();
    let mood = judge_headlines(&titles);
    News { headlines, mood }
}

#[cfg(test)]
mod ported_tests {
    use super::*;

    #[test]
    fn one_headline_does_not_move_the_mood() {
        let mood = judge_headlines(&["Nvidia shares surge after a record high"]);
        assert_eq!(mood.verdict, "neutral");
        assert_eq!(mood.index, 50.0);
        assert_eq!(mood.up, 1);
    }

    #[test]
    fn two_one_sided_headlines_make_fomo() {
        let mood = judge_headlines(&["Chip rally continues", "Nvidia soars on a dividend plan"]);
        assert_eq!(mood.verdict, "fomo");
        assert_eq!(mood.index, 80.0);
        assert!(mood.words.contains(&"rally".to_string()));
        assert!(mood.words.contains(&"soars".to_string()));
    }

    #[test]
    fn two_fear_headlines_make_fud() {
        let mood = judge_headlines(&["Exchange hacked overnight", "Regulator opens an investigation"]);
        assert_eq!(mood.verdict, "fud");
        assert_eq!(mood.index, 20.0);
        assert_eq!(mood.down, 2);
    }

    #[test]
    fn a_headline_that_says_both_is_mixed_and_stays_neutral() {
        let mood = judge_headlines(&["Rally fades as the lawsuit lands", "Another quiet day"]);
        assert_eq!(mood.verdict, "neutral");
        assert_eq!(mood.up, 0);
        assert_eq!(mood.down, 0);
    }

    #[test]
    fn no_headlines_stay_at_the_middle() {
        let mood = judge_headlines(&[]);
        assert_eq!(mood.verdict, "neutral");
        assert_eq!(mood.index, 50.0);
        assert_eq!(mood.total, 0);
    }

    #[test]
    fn word_boundaries_match_javascript() {
        assert!(has_word("A sell-off today", "sell-off"));
        assert!(!has_word("rallying hard", "rally"));
        assert!(has_word("RECORD HIGH!", "record high"));
    }

    #[test]
    fn a_headline_keeps_an_https_picture_and_the_author() {
        let body = serde_json::json!([{
            "title": "Solana weekend",
            "url": "https://example.com/a",
            "image": "https://assets.coingecko.com/a.png",
            "author": "Ada",
            "source_name": "Brief",
            "posted_at": "2026-12-01T00:00:00Z"
        }]);
        let items = headlines_from(&body);
        assert_eq!(items[0].image, "https://assets.coingecko.com/a.png");
        assert_eq!(items[0].author, "Ada");
        let json = serde_json::to_value(&items[0]).unwrap();
        assert_eq!(json["image"], "https://assets.coingecko.com/a.png");
        assert_eq!(json["author"], "Ada");
    }

    #[test]
    fn a_headline_drops_a_picture_that_is_not_https() {
        let body = serde_json::json!([{
            "title": "Solana weekend",
            "url": "https://example.com/a",
            "image": "http://assets.coingecko.com/a.png",
            "author": ""
        }]);
        let items = headlines_from(&body);
        assert!(items[0].image.is_empty());
        assert!(items[0].author.is_empty());
        let json = serde_json::to_value(&items[0]).unwrap();
        assert!(json.get("image").is_none());
        assert!(json.get("author").is_none());
    }

    #[test]
    fn coin_ids_are_lowercase_slugs() {
        assert!(valid_coin_id("bitcoin"));
        assert!(!valid_coin_id("../etc"));
        assert!(!valid_coin_id(""));
    }
}
