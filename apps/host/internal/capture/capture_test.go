package capture

import "testing"

func TestEncodedSize(t *testing.T) {
	for _, tc := range []struct {
		name                  string
		width, height         int
		wantWidth, wantHeight int
	}{
		{"full HD", 1920, 1080, 1280, 720},
		{"ultrawide", 3440, 1440, 1280, 534},
		{"portrait", 1080, 1920, 404, 720},
		{"odd dimensions", 1279, 719, 1278, 718},
		{"smaller display", 640, 480, 640, 480},
	} {
		t.Run(tc.name, func(t *testing.T) {
			display := Display{Width: tc.width, Height: tc.height}
			width, height := encodedSize(display)
			if width != tc.wantWidth || height != tc.wantHeight {
				t.Errorf("encodedSize(%+v) = %dx%d, want %dx%d", display, width, height, tc.wantWidth, tc.wantHeight)
			}
		})
	}
}
