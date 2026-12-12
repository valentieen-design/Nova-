# ADR 0002: Healing thresholds and neutral missing features

Status: accepted, pending calibration

## Decision
- Auto-heal >= 0.90 with unique match (ambiguity margin 0.05). Review 0.75 to 0.90. Fail below 0.75.
- A test ID that is removed scores neutral (0.5). A test ID that changes to a different value scores 0.
- Assertion targets never auto-heal and must keep their role.
- Fingerprints are captured BEFORE the action. Capturing after a click recorded a hidden element (zero geometry) and blocked a valid heal. Found by e2e test, fixed.

## Change from v2
v2 proposed 0.97 / 0.85. With neutral scoring for absent features, a genuine refactor scores ~0.91, so 0.97 would never auto-heal. Thresholds must be recalibrated on labelled repair data before beta.
