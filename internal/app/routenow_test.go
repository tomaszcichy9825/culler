package app

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/tomaszcichy9825/culler/internal/decide"
	"github.com/tomaszcichy9825/culler/internal/journal"
	"github.com/tomaszcichy9825/culler/internal/ops"
	"github.com/tomaszcichy9825/culler/internal/scan"
)

// routeItem is a frame handed to a move or copy that happens now. It carries
// whatever the store held for it, which a route never reads to decide what
// travels: the whole frame goes.
func routeItem(stem string, mask decide.Mask) planned {
	g := pairedGroup(stem)
	rehome(&g, libAbs("/shoot"))
	return planned{
		group:  g,
		hash:   "hash-" + stem,
		record: decide.Record{Verdict: decide.Keep, Mask: mask},
	}
}

// rehome puts a fixture frame's files in dir, written the way the platform
// writes paths, so a planned destination can be compared with a source.
func rehome(g *scan.PhotoGroup, dir string) {
	g.Dir = filepath.FromSlash(dir)
	g.Raw.Path = filepath.Join(g.Dir, filepath.Base(filepath.FromSlash(g.Raw.Path)))
	g.Jpeg.Path = filepath.Join(g.Dir, filepath.Base(filepath.FromSlash(g.Jpeg.Path)))
	for i := range g.Sidecars {
		g.Sidecars[i].Path = filepath.Join(g.Dir, filepath.Base(filepath.FromSlash(g.Sidecars[i].Path)))
	}
}

func TestBuildRoutePlanMovesTheWholeFrameWhateverItsMask(t *testing.T) {
	items := []planned{routeItem("DSCF0001", decide.MaskJPEG)}
	p, err := buildRoutePlan(items, libAbs("/library/selects"), true, libAbs("/library"))
	if err != nil {
		t.Fatal(err)
	}
	// RAW, JPEG and the sidecar: a mask says what a cull drops, and a move
	// that left the masked half behind would strand it in a folder the frame
	// has otherwise left.
	if len(p.actions) != 3 {
		t.Fatalf("planned %d actions, want 3: %v", len(p.actions), p.actions)
	}
	for _, a := range p.actions {
		if a.Verb != ops.VerbMove {
			t.Errorf("a move plans moves, got %q on %s", a.Verb, a.Src)
		}
	}
	if p.actions[0].Dst != libDst("/library/selects/DSCF0001.RAF") {
		t.Errorf("first move lands at %q", p.actions[0].Dst)
	}
	if len(p.dto.Destinations) != 1 {
		t.Fatalf("summary holds %d destinations, want 1", len(p.dto.Destinations))
	}
	got := p.dto.Destinations[0]
	if got.Frames != 1 || got.Files != 3 || got.Verb != "move" {
		t.Errorf("destination summary %+v", got)
	}
	if !strings.Contains(p.dto.Description, "Move to "+libAbs("/library/selects")+" (1 frame)") {
		t.Errorf("description %q", p.dto.Description)
	}
}

func TestBuildRoutePlanCopies(t *testing.T) {
	items := []planned{routeItem("DSCF0001", decide.MaskBoth)}
	p, err := buildRoutePlan(items, "selects", false, libAbs("/library"))
	if err != nil {
		t.Fatal(err)
	}
	for _, a := range p.actions {
		if a.Verb != ops.VerbCopy {
			t.Errorf("a copy plans copies, got %q on %s", a.Verb, a.Src)
		}
	}
	// A bare name hangs off the library root, exactly as a queued route does.
	if p.actions[0].Dst != libDst("/library/selects/DSCF0001.RAF") {
		t.Errorf("first copy lands at %q", p.actions[0].Dst)
	}
}

func TestBuildRoutePlanResolvesADotAgainstTheFramesOwnFolder(t *testing.T) {
	a := routeItem("DSCF0001", decide.MaskBoth)
	b := routeItem("DSCF0002", decide.MaskBoth)
	rehome(&b.group, libAbs("/other"))
	p, err := buildRoutePlan([]planned{a, b}, "./selects", true, libAbs("/library"))
	if err != nil {
		t.Fatal(err)
	}
	if len(p.actions) != 6 {
		t.Fatalf("planned %d actions, want 6: %v", len(p.actions), p.actions)
	}
	// Each frame goes to a subfolder of where it already is: a scope that
	// spans folders must not gather everything under the first one.
	if p.actions[0].Dst != libDst("/shoot/selects/DSCF0001.RAF") {
		t.Errorf("first frame lands at %q", p.actions[0].Dst)
	}
	if p.actions[3].Dst != libDst("/other/selects/DSCF0002.RAF") {
		t.Errorf("second frame lands at %q", p.actions[3].Dst)
	}
}

func TestBuildRoutePlanSkipsAFrameThatIsAlreadyThere(t *testing.T) {
	item := routeItem("DSCF0001", decide.MaskBoth)
	rehome(&item.group, libAbs("/card/DCIM"))
	p, err := buildRoutePlan([]planned{item}, libAbs("/card/DCIM"), true, libAbs("/library"))
	if err != nil {
		t.Fatal(err)
	}
	if len(p.actions) != 0 {
		t.Errorf("a frame cannot be moved onto itself, planned %v", p.actions)
	}
}

// routeRefs opens dir and names its frames the way the grid would.
func routeRefs(t *testing.T, a *App, dir string) []RouteRef {
	t.Helper()
	groups, err := scanCard(t, a, dir)
	if err != nil {
		t.Fatal(err)
	}
	refs := make([]RouteRef, 0, len(groups))
	for _, g := range groups {
		refs = append(refs, RouteRef{Dir: g.Dir, Stem: g.Stem, Hash: g.Hash})
	}
	return refs
}

func libraryApp(t *testing.T) (*App, string) {
	t.Helper()
	a := testApp(t)
	library := filepath.Join(t.TempDir(), "library")
	cfg := a.Config()
	cfg.Behaviour.LibraryRoot = library
	a.cfg = cfg
	return a, library
}

func TestRouteMovesNowAndLeavesEveryOtherDecisionAlone(t *testing.T) {
	a, library := libraryApp(t)
	dir := card(t)
	refs := routeRefs(t, a, dir)
	if len(refs) != 2 {
		t.Fatalf("scanned %d frames, want 2", len(refs))
	}
	// The second frame is cut and is not part of the move: moving one frame
	// must not carry out a cull nobody asked to apply.
	if err := NewDecisionService(a).SetVerdict(refs[1].Hash, refs[1].Dir, refs[1].Stem, "cut", "rj"); err != nil {
		t.Fatal(err)
	}

	batch, err := NewApplyService(a, nil).Route(refs[:1], "selects", "move")
	if err != nil {
		t.Fatalf("Route: %v", err)
	}
	for _, action := range batch.Actions {
		if action.Outcome != journal.OutcomeOK {
			t.Fatalf("%s %s: %s", action.Verb, action.Src, action.Err)
		}
	}
	for _, name := range []string{"DSCF0001.RAF", "DSCF0001.JPG", "DSCF0001.RAF.xmp"} {
		if exists(t, filepath.Join(dir, name)) {
			t.Errorf("%s was left behind by the move", name)
		}
		if !exists(t, filepath.Join(library, "selects", name)) {
			t.Errorf("%s never reached the destination", name)
		}
	}
	if !exists(t, filepath.Join(dir, "DSCF0002.JPG")) {
		t.Error("a cut frame outside the move was taken off disk")
	}
	if len(batch.Removed) != 1 || batch.Removed[0].Stem != "DSCF0001" {
		t.Errorf("removed = %+v, want DSCF0001 alone", batch.Removed)
	}

	store, err := a.decisions()
	if err != nil {
		t.Fatal(err)
	}
	if r, ok, err := store.Get(refs[1].Hash, refs[1].Dir, refs[1].Stem); err != nil {
		t.Fatal(err)
	} else if !ok || r.Verdict != decide.Cut {
		t.Errorf("the other frame's cut must still be pending: %v %+v", ok, r)
	}
}

func TestRouteCarriesTheDecisionWithAMoveAndUndoBringsItBack(t *testing.T) {
	a, library := libraryApp(t)
	dir := card(t)
	ref := routeRefs(t, a, dir)[0]

	decisions := NewDecisionService(a)
	if err := decisions.SetVerdict(ref.Hash, ref.Dir, ref.Stem, "keep", "j"); err != nil {
		t.Fatal(err)
	}
	if err := decisions.SetRating(ref.Hash, ref.Dir, ref.Stem, 4); err != nil {
		t.Fatal(err)
	}

	apply := NewApplyService(a, nil)
	if _, err := apply.Route([]RouteRef{ref}, "selects", "move"); err != nil {
		t.Fatalf("Route: %v", err)
	}

	store, err := a.decisions()
	if err != nil {
		t.Fatal(err)
	}
	// A photograph judged and starred in one folder is the same photograph in
	// the next: the keep, its mask and the stars arrive with the files.
	arrived, ok, err := store.Get(ref.Hash, filepath.Join(library, "selects"), ref.Stem)
	if err != nil {
		t.Fatal(err)
	}
	if !ok || arrived.Verdict != decide.Keep || arrived.Mask != decide.MaskJPEG || arrived.Rating != 4 {
		t.Errorf("decision at the destination = %v %+v, want keep/j/4", ok, arrived)
	}
	// The RAW travelled too, mask or no mask: nothing is stranded.
	if !exists(t, filepath.Join(library, "selects", "DSCF0001.RAF")) {
		t.Error("the masked-out RAW was left behind")
	}
	if left, ok, err := store.Get(ref.Hash, ref.Dir, ref.Stem); err != nil {
		t.Fatal(err)
	} else if ok && left.Verdict != decide.Undecided {
		t.Errorf("a verdict was left on a frame that is no longer there: %+v", left)
	}

	if err := apply.Undo(); err != nil {
		t.Fatalf("Undo: %v", err)
	}
	for _, name := range []string{"DSCF0001.RAF", "DSCF0001.JPG", "DSCF0001.RAF.xmp"} {
		if !exists(t, filepath.Join(dir, name)) {
			t.Errorf("undo did not bring %s back", name)
		}
	}
	back, ok, err := store.Get(ref.Hash, ref.Dir, ref.Stem)
	if err != nil {
		t.Fatal(err)
	}
	if !ok || back.Verdict != decide.Keep || back.Mask != decide.MaskJPEG || back.Rating != 4 {
		t.Errorf("decision after undo = %v %+v, want keep/j/4", ok, back)
	}
}

func TestRouteCopyLeavesTheSourceAndItsDecisionAlone(t *testing.T) {
	a, library := libraryApp(t)
	dir := card(t)
	ref := routeRefs(t, a, dir)[0]

	batch, err := NewApplyService(a, nil).Route([]RouteRef{ref}, "selects", "copy")
	if err != nil {
		t.Fatalf("Route: %v", err)
	}
	for _, name := range []string{"DSCF0001.RAF", "DSCF0001.JPG", "DSCF0001.RAF.xmp"} {
		if !exists(t, filepath.Join(dir, name)) {
			t.Errorf("a copy took %s away", name)
		}
		if !exists(t, filepath.Join(library, "selects", name)) {
			t.Errorf("%s never reached the destination", name)
		}
	}
	if len(batch.Removed) != 0 || len(batch.Unrouted) != 0 || len(batch.Reshaped) != 0 {
		t.Errorf("a copy changes nothing about the frame it read: %+v", batch)
	}
	// Copying an undecided frame is not a judgement of it.
	store, err := a.decisions()
	if err != nil {
		t.Fatal(err)
	}
	if r, ok, err := store.Get(ref.Hash, ref.Dir, ref.Stem); err != nil {
		t.Fatal(err)
	} else if ok {
		t.Errorf("a copy recorded a decision nobody made: %+v", r)
	}
}

func TestRouteRefusesAFrameThatIsNoLongerTheOneNamed(t *testing.T) {
	a, _ := libraryApp(t)
	dir := card(t)
	ref := routeRefs(t, a, dir)[0]
	ref.Hash = "not-this-file"

	if _, err := NewApplyService(a, nil).Route([]RouteRef{ref}, "selects", "move"); err == nil {
		t.Fatal("a frame whose content changed since it was shown was moved anyway")
	}
	if !exists(t, filepath.Join(dir, "DSCF0001.JPG")) {
		t.Error("the refused frame was moved")
	}
}

func TestRouteRefusesAnUnknownVerb(t *testing.T) {
	a, _ := libraryApp(t)
	dir := card(t)
	refs := routeRefs(t, a, dir)
	if _, err := NewApplyService(a, nil).Route(refs, "selects", "trash"); err == nil {
		t.Fatal("a verb that is neither move nor copy was accepted")
	}
}

func TestPlanRouteTouchesNothing(t *testing.T) {
	a, library := libraryApp(t)
	dir := card(t)
	refs := routeRefs(t, a, dir)

	plan, err := NewApplyService(a, nil).PlanRoute(refs, "selects", "move")
	if err != nil {
		t.Fatalf("PlanRoute: %v", err)
	}
	// Three files of the pair and the lone JPEG.
	if len(plan.Actions) != 4 {
		t.Errorf("planned %d actions, want 4: %+v", len(plan.Actions), plan.Actions)
	}
	if exists(t, library) {
		t.Error("planning created the destination")
	}
	if !exists(t, filepath.Join(dir, "DSCF0001.RAF")) {
		t.Error("planning moved a file")
	}
}

// Keeping one half of a pair drops the other and leaves the frame where it is.
// The batch has to say so: the grid drops what Removed names, and a frame that
// still has a file on disk must not vanish from the sheet.
func TestApplyReportsAHalfDropAsReshapedNotRemoved(t *testing.T) {
	a := testApp(t)
	dir := card(t)
	ref := routeRefs(t, a, dir)[0]
	if err := NewDecisionService(a).SetVerdict(ref.Hash, ref.Dir, ref.Stem, "keep", "j"); err != nil {
		t.Fatal(err)
	}

	batch, err := NewApplyService(a, nil).ApplyScope([]FrameRef{{Dir: ref.Dir, Hash: ref.Hash}})
	if err != nil {
		t.Fatalf("ApplyScope: %v", err)
	}
	if exists(t, filepath.Join(dir, "DSCF0001.RAF")) {
		t.Fatal("the RAW was not dropped")
	}
	if !exists(t, filepath.Join(dir, "DSCF0001.JPG")) {
		t.Fatal("the kept JPEG was taken")
	}
	if len(batch.Removed) != 0 {
		t.Errorf("a frame with a file still on disk was reported removed: %+v", batch.Removed)
	}
	if len(batch.Reshaped) != 1 || batch.Reshaped[0].Stem != "DSCF0001" {
		t.Errorf("reshaped = %+v, want DSCF0001", batch.Reshaped)
	}
}

func TestUndoPreviewNamesTheBatchUndoWouldReverse(t *testing.T) {
	a, _ := libraryApp(t)
	dir := card(t)
	refs := routeRefs(t, a, dir)
	apply := NewApplyService(a, nil)

	if _, err := apply.UndoPreview(); err == nil {
		t.Fatal("an empty journal offered something to undo")
	}

	batch, err := apply.Route(refs[:1], "selects", "move")
	if err != nil {
		t.Fatalf("Route: %v", err)
	}
	preview, err := apply.UndoPreview()
	if err != nil {
		t.Fatalf("UndoPreview: %v", err)
	}
	if preview.ID != batch.ID || preview.Files != 3 || !strings.HasPrefix(preview.Description, "Move to ") {
		t.Errorf("preview = %+v, want batch %s with 3 files", preview, batch.ID)
	}

	// Undo by id refuses a batch other than the one the user was shown.
	if err := apply.UndoBatch("some-other-batch"); err == nil {
		t.Fatal("undo reversed a batch the user was not shown")
	}
	if exists(t, filepath.Join(dir, "DSCF0001.JPG")) {
		t.Fatal("a refused undo moved files")
	}
	if err := apply.UndoBatch(batch.ID); err != nil {
		t.Fatalf("UndoBatch: %v", err)
	}
	if !exists(t, filepath.Join(dir, "DSCF0001.JPG")) {
		t.Error("undo did not bring the frame back")
	}
}

func TestRouteOfAFrameAlreadyThereSaysSo(t *testing.T) {
	a, _ := libraryApp(t)
	dir := card(t)
	refs := routeRefs(t, a, dir)
	if _, err := NewApplyService(a, nil).Route(refs, dir, "move"); err == nil {
		t.Fatal("moving frames into the folder they are in reported success")
	}
	if _, err := os.Stat(filepath.Join(dir, "DSCF0001.JPG")); err != nil {
		t.Errorf("the frame was disturbed: %v", err)
	}
}
