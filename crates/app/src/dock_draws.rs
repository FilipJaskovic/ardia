use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

pub const LONGEST_WAIT: Duration = Duration::from_secs(1);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Turn {
    Drop,
    LookAgain,
    Draw,
}

#[derive(Default)]
pub struct DockDraws(AtomicU64);

impl DockDraws {
    pub const fn new() -> Self {
        DockDraws(AtomicU64::new(0))
    }

    pub fn begin(&self) -> u64 {
        self.0.fetch_add(1, Ordering::AcqRel) + 1
    }

    pub fn is_latest(&self, draw: u64) -> bool {
        self.0.load(Ordering::Acquire) == draw
    }

    pub fn turn(&self, draw: u64, waited: Duration, sliding: impl FnOnce() -> bool) -> Turn {
        if !self.is_latest(draw) {
            Turn::Drop
        } else if waited < LONGEST_WAIT && sliding() {
            Turn::LookAgain
        } else {
            Turn::Draw
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const LOOK_AGAIN: u64 = 100;
    const SLIDE: u64 = 250;

    #[derive(Clone, Copy)]
    enum Event {
        Slide(u64),
        Follow(&'static str),
        Pick(&'static str),
        Hide,
        Quit,
    }

    struct Waiting {
        at: u64,
        draw: u64,
        icon: &'static str,
        waits: bool,
        waited: u64,
    }

    fn dock(events: &[(u64, Event)]) -> Vec<(u64, &'static str)> {
        let draws = DockDraws::new();
        let mut events = events.to_vec();
        let mut waiting: Vec<Waiting> = Vec::new();
        let mut sliding_until = 0;
        let mut drawn = Vec::new();
        for now in 0..2_000 {
            while events.first().is_some_and(|(at, _)| *at == now) {
                let (icon, waits) = match events.remove(0).1 {
                    Event::Slide(lasts) => {
                        sliding_until = now + lasts;
                        continue;
                    }
                    Event::Hide => {
                        sliding_until = 0;
                        continue;
                    }
                    Event::Quit => return drawn,
                    Event::Follow(icon) => (icon, true),
                    Event::Pick(icon) => (icon, false),
                };
                waiting.push(Waiting {
                    at: now,
                    draw: draws.begin(),
                    icon,
                    waits,
                    waited: 0,
                });
            }
            for mut held in std::mem::take(&mut waiting) {
                if held.at > now {
                    waiting.push(held);
                    continue;
                }
                let waited = Duration::from_millis(held.waited);
                match draws.turn(held.draw, waited, || held.waits && now < sliding_until) {
                    Turn::Drop => {}
                    Turn::Draw => drawn.push((now, held.icon)),
                    Turn::LookAgain => {
                        held.at += LOOK_AGAIN;
                        held.waited += LOOK_AGAIN;
                        waiting.push(held);
                    }
                }
            }
        }
        assert!(waiting.is_empty(), "no icon waits forever");
        drawn
    }

    use Event::{Follow, Hide, Pick, Quit, Slide};

    #[test]
    fn a_dock_icon_drawn_off_the_main_thread_never_replaces_a_newer_one() {
        let draws = DockDraws::new();
        let tinted = draws.begin();
        assert!(draws.is_latest(tinted));
        let picked = draws.begin();
        assert!(
            !draws.is_latest(tinted),
            "a slow tinted draw that lands after a newer pick is dropped"
        );
        assert!(draws.is_latest(picked));
    }

    #[test]
    fn a_profile_switch_draws_its_icon_once_after_the_slide() {
        assert_eq!(dock(&[(0, Slide(SLIDE)), (0, Follow("b"))]), [(300, "b")]);
    }

    #[test]
    fn a_profile_only_passed_on_the_way_never_draws_its_icon() {
        let through = [
            (0, Slide(SLIDE)),
            (0, Follow("b")),
            (120, Slide(SLIDE)),
            (120, Follow("c")),
        ];
        assert_eq!(dock(&through), [(420, "c")]);
    }

    #[test]
    fn an_icon_picked_in_settings_shows_at_once_and_stays() {
        let picked = [(0, Slide(SLIDE)), (0, Follow("b")), (50, Pick("plum"))];
        assert_eq!(dock(&picked), [(50, "plum")]);
    }

    #[test]
    fn quitting_during_a_slide_draws_nothing() {
        let quit = [(0, Slide(SLIDE)), (0, Follow("b")), (50, Quit)];
        assert_eq!(dock(&quit), []);
    }

    #[test]
    fn a_change_without_a_slide_draws_at_once() {
        assert_eq!(dock(&[(0, Follow("b"))]), [(0, "b")]);
    }

    #[test]
    fn hiding_the_window_ends_the_wait() {
        let hidden = [(0, Slide(5_000)), (0, Follow("b")), (50, Hide)];
        assert_eq!(dock(&hidden), [(100, "b")]);
    }

    #[test]
    fn a_slide_that_never_ends_holds_the_icon_no_longer_than_the_limit() {
        let stuck = [(0, Slide(u64::MAX)), (0, Follow("b"))];
        assert_eq!(dock(&stuck), [(1_000, "b")]);
    }

    #[test]
    fn a_theme_change_during_the_wait_replaces_the_icon_that_waited() {
        let changed = [(0, Slide(SLIDE)), (0, Follow("b")), (90, Follow("b dark"))];
        assert_eq!(dock(&changed), [(290, "b dark")]);
    }

    #[test]
    fn every_order_of_events_ends_on_the_newest_icon_and_never_draws_mid_slide() {
        const ICONS: [&str; 5] = ["0", "1", "2", "3", "4"];
        for mut code in 0..5usize.pow(5) {
            let (mut events, mut sliding_until, mut newest) = (Vec::new(), 0, None);
            let mut pick_times = Vec::new();
            let mut slides = Vec::new();
            for (step, icon) in ICONS.into_iter().enumerate() {
                let at = step as u64 * 70;
                match code % 5 {
                    0 => {
                        events.extend([(at, Slide(SLIDE)), (at, Follow(icon))]);
                        sliding_until = at + SLIDE;
                        slides.push(at..sliding_until);
                        newest = Some(icon);
                    }
                    1 => {
                        events.push((at, Follow(icon)));
                        newest = Some(icon);
                    }
                    2 => {
                        events.push((at, Pick(icon)));
                        pick_times.push(at);
                        newest = Some(icon);
                    }
                    3 => {
                        events.push((at, Hide));
                        for slide in &mut slides {
                            slide.end = slide.end.min(at);
                        }
                    }
                    _ => {}
                }
                code /= 5;
            }
            let drawn = dock(&events);
            assert_eq!(drawn.last().map(|(_, icon)| *icon), newest, "{drawn:?}");
            for (at, icon) in &drawn {
                assert!(
                    pick_times.contains(at) || !slides.iter().any(|slide| slide.contains(at)),
                    "{icon} was drawn at {at} during a slide: {drawn:?}"
                );
            }
            assert!(
                drawn
                    .last()
                    .is_none_or(|(at, _)| *at <= sliding_until.max(280) + LOOK_AGAIN)
            );
        }
    }
}
