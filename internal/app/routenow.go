package app

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/tomaszcichy9825/culler/internal/decide"
	"github.com/tomaszcichy9825/culler/internal/journal"
	"github.com/tomaszcichy9825/culler/internal/ops"
	"github.com/tomaszcichy9825/culler/internal/platform"
	"github.com/tomaszcichy9825/culler/internal/scan"
)

// RouteRef names one frame to move or copy right now: the folder it is in, its
// stem, and the identity the grid knows it by. The stem is what lets the frame
// be found without reading every file in the folder, and the hash is what
// proves the file found is still the one the user was looking at.
type RouteRef struct {
	Dir  string `json:"dir"`
	Stem string `json:"stem"`
	Hash string `json:"hash"`
}

// PlanRoute reports what moving or copying the named frames to dest would do,
// and does none of it.
func (s *ApplyService) PlanRoute(refs []RouteRef, dest, verb string) (PlanDTO, error) {
	p, err := s.planRoute(refs, dest, verb)
	if err != nil {
		return PlanDTO{}, err
	}
	return p.dto, nil
}

// Route moves or copies the named frames to dest now, as one journal batch.
//
// It is the file operation and nothing else. The verdicts waiting in the
// folder are not applied, the frames named are not judged by being moved, and
// each one travels whole — RAW, JPEG and sidecars — whatever its mask says: a
// mask is what a cull drops, and a move that honoured it would strand the
// masked half in a folder the frame has otherwise left.
//
// A moved frame takes its verdict, mask and rating with it, because the
// decision store keys on where a frame is and a photograph judged in one
// folder is the same photograph in the next.
func (s *ApplyService) Route(refs []RouteRef, dest, verb string) (BatchDTO, error) {
	p, err := s.planRoute(refs, dest, verb)
	if err != nil {
		return BatchDTO{}, err
	}
	if len(p.planned) == 0 {
		return BatchDTO{}, errors.New("nothing to do: those frames are already in that folder")
	}
	trasher, err := s.app.scopeTrasher()
	if err != nil {
		return BatchDTO{}, err
	}
	dto, err := s.execute(p, trasher, nil)
	if err != nil {
		return dto, err
	}
	// Best-effort, like the catalogue prune: the files have already moved, and
	// failing the batch over a decision that did not follow would report a
	// move that happened as one that did not.
	_ = s.carryDecisions(p.planned, dto)
	return dto, nil
}

// planRoute collects the named frames and plans their journey.
func (s *ApplyService) planRoute(refs []RouteRef, dest, verb string) (plan, error) {
	var move bool
	switch decide.Verb(verb) {
	case decide.VerbMove:
		move = true
	case decide.VerbCopy:
	default:
		return plan{}, fmt.Errorf("unknown route verb %q: want %q or %q", verb, decide.VerbMove, decide.VerbCopy)
	}
	r, err := planRules(s.app.Config())
	if err != nil {
		return plan{}, err
	}
	items, err := s.collectRoute(refs, move)
	if err != nil {
		return plan{}, err
	}
	if len(items) == 0 {
		return plan{}, errors.New("none of those frames could be found — the folder has changed since it was opened; open it again")
	}
	return buildRoutePlan(items, dest, move, r.libraryRoot)
}

// collectRoute finds the named frames on disk, one scan per folder. A frame is
// looked up by its stem and then identified, so the read is one head per frame
// named rather than one per frame in the folder; a file that no longer hashes
// to what the grid showed is left out, because it is not the photograph the
// user asked to move.
func (s *ApplyService) collectRoute(refs []RouteRef, move bool) ([]planned, error) {
	byDir := map[string]map[string]string{}
	var order []string
	for _, ref := range refs {
		dir, err := expandPath(ref.Dir)
		if err != nil {
			return nil, err
		}
		if _, seen := byDir[dir]; !seen {
			order = append(order, dir)
			byDir[dir] = map[string]string{}
		}
		byDir[dir][ref.Stem] = ref.Hash
	}

	store, err := s.app.decisions()
	if err != nil {
		return nil, err
	}

	var items []planned
	s.report(ApplyPhasePlanning, 0, len(order))
	for i, dir := range order {
		info, err := os.Stat(dir)
		if err != nil {
			return nil, fmt.Errorf("open folder: %w", err)
		}
		if !info.IsDir() {
			return nil, fmt.Errorf("%s is not a folder", dir)
		}
		groups, err := scan.ScanDir(dir, s.app.Config().ScanConfig())
		if err != nil {
			return nil, fmt.Errorf("scan %s: %w", dir, err)
		}
		wanted := byDir[dir]
		shortlist := make([]scan.PhotoGroup, 0, len(wanted))
		for _, g := range groups {
			if _, ok := wanted[g.Stem]; ok {
				shortlist = append(shortlist, g)
			}
		}
		computed := hashGroupsWith(shortlist, s.app.hashWorkers(platform.IsNetwork(dir)), s.identity(), nil)
		for j, g := range shortlist {
			h := computed[j]
			if h == "" || h != wanted[g.Stem] {
				continue
			}
			rec, _, err := store.Get(h, g.Dir, g.Stem)
			if err != nil {
				return nil, fmt.Errorf("read decisions: %w", err)
			}
			if !move {
				// A copy leaves the frame and everything decided about it where
				// they are, a queued destination included: copying to one place
				// now is not the journey to another that is still owed.
				rec.Destination, rec.Verb = "", ""
			}
			items = append(items, planned{group: g, hash: h, record: rec})
		}
		s.report(ApplyPhasePlanning, i+1, len(order))
	}
	return items, nil
}

// buildRoutePlan plans one verb over whole frames. It is pure.
//
// A destination written "./name" hangs off each frame's own folder rather than
// the library root, so "a subfolder of where these are" can be said once for a
// scope that spans several folders.
func buildRoutePlan(items []planned, dest string, move bool, libraryRoot string) (plan, error) {
	p := plan{dto: PlanDTO{Counts: map[string]int{}}}
	sizes := map[string]int64{}
	summary := DestinationPlanDTO{Path: dest, Verb: routeVerb(move)}

	trimmed := strings.TrimSpace(dest)
	here := trimmed == "." || strings.HasPrefix(trimmed, "./") || strings.HasPrefix(trimmed, `.\`)
	var shared string
	if !here {
		target, err := resolveDestination(trimmed, libraryRoot)
		if err != nil {
			return plan{}, err
		}
		shared = target
	}

	for _, it := range items {
		target := shared
		if here {
			target = filepath.Join(it.group.Dir, trimmed[1:])
		}
		actions, err := routeOp(target, ops.HalvesBoth, move).Plan([]scan.PhotoGroup{it.group})
		if err != nil {
			return plan{}, fmt.Errorf("plan %s for %s: %w", dest, it.group.Stem, err)
		}
		// A frame already in the folder it is being sent to has nowhere to go.
		// Planned anyway, every file would be refused as an overwrite of itself.
		actions = withoutSelf(actions)
		if len(actions) == 0 {
			continue
		}
		it.actions = actions
		summary.Frames++
		summary.Files += len(actions)
		collectSizes(sizes, it.group)
		for _, a := range actions {
			summary.Bytes += sizes[a.Src]
		}
		p.planned = append(p.planned, it)
		p.actions = append(p.actions, actions...)
	}

	p.dto.Actions = make([]ActionDTO, 0, len(p.actions))
	for _, a := range p.actions {
		p.dto.Actions = append(p.dto.Actions, ActionDTO{Verb: string(a.Verb), Src: a.Src, Dst: a.Dst})
		p.dto.TotalBytes += sizes[a.Src]
	}
	p.dto.Description = "Nothing to " + routeVerb(move)
	if summary.Frames > 0 {
		p.dto.Destinations = []DestinationPlanDTO{summary}
		p.dto.Description = fmt.Sprintf("%s %s (%d %s)", importVerb(move), dest, summary.Frames, pluralFrames(summary.Frames))
	}
	return p, nil
}

// withoutSelf drops the actions whose destination is their own source.
func withoutSelf(actions []ops.FileAction) []ops.FileAction {
	out := actions[:0:0]
	for _, a := range actions {
		if filepath.Clean(a.Src) != filepath.Clean(a.Dst) {
			out = append(out, a)
		}
	}
	return out
}

// carryDecisions records each moved frame's verdict, mask and rating at the
// place it landed. Only frames whose files all arrived are carried, and where
// a frame landed is read from the batch rather than the plan: the collision
// policy may have renamed it on the way in.
func (s *ApplyService) carryDecisions(items []planned, batch BatchDTO) error {
	landed := make(map[string]string, len(batch.Actions))
	for _, a := range batch.Actions {
		if a.Outcome == journal.OutcomeOK && ops.Verb(a.Verb) == ops.VerbMove {
			landed[a.Src] = a.Dst
		}
	}

	var verdicts []decide.VerdictItem
	var ratings []decide.RatingItem
	for _, it := range items {
		if it.record.Verdict == decide.Undecided && it.record.Rating == 0 {
			continue
		}
		whole := true
		for _, a := range it.actions {
			if landed[a.Src] == "" {
				whole = false
				break
			}
		}
		ref := primaryRef(it.group)
		if !whole || ref == nil {
			continue
		}
		dst := landed[ref.Path]
		dir := filepath.Dir(dst)
		stem := strings.TrimSuffix(filepath.Base(dst), filepath.Ext(dst))
		if it.record.Verdict != decide.Undecided {
			verdicts = append(verdicts, decide.VerdictItem{
				Hash: it.hash, Dir: dir, Stem: stem, Verdict: it.record.Verdict, Mask: it.record.Mask,
			})
		}
		if it.record.Rating > 0 {
			ratings = append(ratings, decide.RatingItem{Hash: it.hash, Dir: dir, Stem: stem, Rating: it.record.Rating})
		}
	}
	if len(verdicts) == 0 && len(ratings) == 0 {
		return nil
	}
	store, err := s.app.decisions()
	if err != nil {
		return err
	}
	if err := store.SetVerdictBatch(verdicts); err != nil {
		return err
	}
	return store.SetRatingBatch(ratings)
}
