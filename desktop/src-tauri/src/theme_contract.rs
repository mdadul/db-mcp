//! Theme limits and built-in theme ids. The source of truth is
//! client/src/theme/theme-contract.json, which the client imports too.

use serde::Deserialize;

const CONTRACT: &str = include_str!("../../../client/src/theme/theme-contract.json");

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ThemeContract {
    theme_id_max_length: usize,
    theme_name_max_length: usize,
    built_in_theme_ids: Vec<String>,
}

fn contract() -> ThemeContract {
    serde_json::from_str(CONTRACT).expect("theme-contract.json matches ThemeContract")
}

pub fn validate_theme_id(id: &str) -> Result<(), String> {
    let max = contract().theme_id_max_length;
    let valid = !id.is_empty()
        && id.len() <= max
        && id
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-');
    if valid {
        Ok(())
    } else {
        Err(format!("Theme id must match ^[a-z0-9-]{{1,{max}}}$"))
    }
}

pub fn validate_theme_name(name: &str) -> Result<(), String> {
    let max = contract().theme_name_max_length;
    if name.trim().is_empty() {
        return Err("Theme name cannot be empty".to_owned());
    }
    if name.len() > max {
        return Err(format!("Theme name must be {max} characters or fewer"));
    }
    Ok(())
}

pub fn is_built_in_theme_id(id: &str) -> bool {
    contract()
        .built_in_theme_ids
        .iter()
        .any(|built_in| built_in == id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn theme_id_accepts_safe_ids_and_rejects_paths_and_uppercase() {
        assert!(validate_theme_id("my-dark-theme-2").is_ok());
        assert!(validate_theme_id("../outside").is_err());
        assert!(validate_theme_id("UPPERCASE").is_err());
        assert!(validate_theme_id("").is_err());
    }

    #[test]
    fn theme_id_length_limit_comes_from_the_contract() {
        let max = contract().theme_id_max_length;
        assert!(validate_theme_id(&"a".repeat(max)).is_ok());
        assert!(validate_theme_id(&"a".repeat(max + 1)).is_err());
    }

    #[test]
    fn theme_name_rejects_blank_and_overlong_names() {
        assert!(validate_theme_name("My theme").is_ok());
        assert!(validate_theme_name("   ").is_err());
        assert!(validate_theme_name(&"a".repeat(contract().theme_name_max_length + 1)).is_err());
    }

    #[test]
    fn built_in_ids_are_protected_from_replacement() {
        assert!(is_built_in_theme_id("default"));
        assert!(is_built_in_theme_id("gruvbox"));
        assert!(!is_built_in_theme_id("my-theme"));
    }
}
