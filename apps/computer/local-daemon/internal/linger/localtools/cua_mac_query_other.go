//go:build !darwin

package localtools

import (
	"context"
	"errors"
)

var errMacQueryUnsupportedOS = errors.New("macos query helper requires darwin")

func macQueryNativeExpected(context.Context) bool { return false }

func macQueryHelperActive() bool { return false }

func closeMacQueryHelper() {}

func queryMacWindowDisplayInfo(context.Context, int, float64) (windowDisplayInfo, bool, error) {
	return windowDisplayInfo{}, false, errMacQueryUnsupportedOS
}

func queryMacModalPanels(context.Context, int) ([]modalPanel, error) {
	return nil, errMacQueryUnsupportedOS
}

func queryMacAllFloatingPanels(context.Context) ([]modalPanel, error) {
	return nil, errMacQueryUnsupportedOS
}

func queryMacAppPathByName(context.Context, string) (string, error) {
	return "", errMacQueryUnsupportedOS
}

func queryMacActivateAppPID(context.Context, int) error {
	return errMacQueryUnsupportedOS
}

func queryMacEnableElectronAX(context.Context, int) (bool, error) {
	return false, errMacQueryUnsupportedOS
}

func queryMacBackgroundAXType(context.Context, int, int64, string, bool) (macBackgroundAXTypeResult, error) {
	return macBackgroundAXTypeResult{Status: "ineligible"}, errMacQueryUnsupportedOS
}

func queryMacBackgroundAXPress(context.Context, macBackgroundAXPressRequest) (macBackgroundAXPressResult, error) {
	return macBackgroundAXPressResult{Status: "ineligible"}, errMacQueryUnsupportedOS
}

func warmupMacCGQueryAsync() {}

func queryMacPasteboardChangeCount(context.Context) (int64, error) {
	return 0, errMacQueryUnsupportedOS
}

func queryMacPasteboardSaveSet(context.Context, string) (int64, string, error) {
	return 0, "", errMacQueryUnsupportedOS
}

func queryMacPasteboardRestore(context.Context, int64, string) error {
	return errMacQueryUnsupportedOS
}
