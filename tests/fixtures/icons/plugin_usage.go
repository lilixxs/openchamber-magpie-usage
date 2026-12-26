package provider

const (
	MiMoID            = "mimo"
	CommandCodePlanID = "command-code-plan"
)

// movedCards keeps the built-in channels that no longer have a card face in
// cards_kept.go. The value's second field is the usage-card icon.
var movedCards = map[string]struct {
	name string
	icon string
	site string
}{
	MiMoID:            {name: "MiMo", icon: "mimo-color", site: "https://example.com/mimo"},
	CommandCodePlanID: {name: "Command Code", icon: "commandcode", site: "https://example.com/cc"},
	"literal-provider": {name: "Literal", icon: "literal-mark", site: "https://example.com/lit"},
	"positional-provider": {"Positional", "positional-mark", "https://example.com/pos"},
	DynamicIconID: {name: "Dynamic", icon: dynamicIcon(), site: ""},
}
