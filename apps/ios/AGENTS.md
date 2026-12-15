# iPhone interface

Preserve the existing SwiftUI appearance. Start with the corresponding view in
`Dispatch/Components.swift` or the feature that owns it. Extend that component
for new states and reuse its typography, surfaces, spacing and touch targets.
Keep message actions and timestamps together in `MessageFooter`.

Show new shared states in `Dispatch/ComponentGallery.swift` using the shipping
views and synthetic data. Check them in the actual screen at narrow and wide
widths, with large text and in both appearances. Keep preview data out of Release.
