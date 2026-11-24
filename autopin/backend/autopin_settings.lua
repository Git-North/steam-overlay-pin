-- Which overlay windows Overlay Auto-Pin pins. Change a value to false and rebuild the plugin
-- (starlight pack -o dist) to stop auto-pinning that window. Anything that is not exactly true or false
-- is ignored and the default (true) is used.
return {
    notes   = true,   -- the overlay's Notes window
    browser = true,   -- the overlay's web browser window
}
