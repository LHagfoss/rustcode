def select(profiles, name):
    return next((profile for profile in profiles if profile["name"] == name), profiles[0])
