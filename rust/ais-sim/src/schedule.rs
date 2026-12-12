//! Reporting intervals, after ITU-R M.1371-5 Annex 1 Table 1 (Class A) and
//! the Class B "CS" rates. Simplified: no faster rate while changing course.

use crate::scenario::ShipClass;

/// Static and voyage data (type 5, type 24 A+B): every 6 minutes.
pub const STATIC_INTERVAL_S: f64 = 360.0;

/// Base station report (type 4): every 10 s.
pub const AIS_BASE_INTERVAL_S: f64 = 10.0;

/// Aid-to-navigation report (type 21): every 3 minutes.
pub const ATON_INTERVAL_S: f64 = 180.0;

/// SAR aircraft position (type 9): every 10 s.
pub const SAR_INTERVAL_S: f64 = 10.0;

/// A simulated station's safety broadcast (type 14): every 10 minutes.
pub const SAFETY_INTERVAL_S: f64 = 600.0;

/// Seconds between two position reports.
pub fn position_interval_s(class: ShipClass, nav_status: u8, sog_kn: f64) -> f64 {
    match class {
        ShipClass::A => {
            if matches!(nav_status, 1 | 5) && sog_kn <= 3.0 {
                180.0
            } else if sog_kn <= 14.0 {
                10.0
            } else if sog_kn <= 23.0 {
                6.0
            } else {
                2.0
            }
        }
        ShipClass::B => {
            if sog_kn > 2.0 {
                30.0
            } else {
                180.0
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ShipClass::*;

    #[test]
    fn class_a_rates_follow_speed_and_status() {
        assert_eq!(position_interval_s(A, 1, 0.0), 180.0);
        assert_eq!(position_interval_s(A, 5, 0.0), 180.0);
        // At anchor but dragging faster than 3 kn: report as under way.
        assert_eq!(position_interval_s(A, 1, 5.0), 10.0);
        assert_eq!(position_interval_s(A, 0, 0.0), 10.0);
        assert_eq!(position_interval_s(A, 0, 14.0), 10.0);
        assert_eq!(position_interval_s(A, 0, 14.5), 6.0);
        assert_eq!(position_interval_s(A, 0, 23.0), 6.0);
        assert_eq!(position_interval_s(A, 0, 30.0), 2.0);
    }

    #[test]
    fn class_b_rates() {
        assert_eq!(position_interval_s(B, 0, 6.0), 30.0);
        assert_eq!(position_interval_s(B, 0, 1.5), 180.0);
    }
}
